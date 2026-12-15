import AppKit
import Foundation
import QuartzCore
import Virtualization

@MainActor
final class ShellAppDelegate: NSObject, NSApplicationDelegate {
    let controller: VMController

    init(controller: VMController) {
        self.controller = controller
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    func applicationWillTerminate(_ notification: Notification) {
        controller.stop()
    }
}

struct Arguments {
    var disk: String
    var seed: String?
    var stateDir: String
    var windowed: Bool = true
}

func parseArguments() -> Arguments? {
    var disk: String?
    var seed: String?
    var stateDir: String?
    var windowed = true
    var iterator = CommandLine.arguments.dropFirst().makeIterator()
    while let arg = iterator.next() {
        switch arg {
        case "--disk": disk = iterator.next()
        case "--seed": seed = iterator.next()
        case "--state": stateDir = iterator.next()
        case "--no-window": windowed = false
        default:
            if arg.hasPrefix("--") {
                FileHandle.standardError.write("unknown argument: \(arg)\n".data(using: .utf8)!)
                return nil
            }
        }
    }
    guard let disk else {
        FileHandle.standardError.write("usage: ButlerVM --disk <raw image> [--seed <seed iso>] [--state <dir>]\n".data(using: .utf8)!)
        return nil
    }
    return Arguments(
        disk: disk,
        seed: seed,
        stateDir: stateDir ?? NSHomeDirectory() + "/.butlervm/state",
        windowed: windowed
    )
}

guard let args = parseArguments() else { exit(2) }

let stateDir = URL(fileURLWithPath: args.stateDir)
try? FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)

let controller = VMController(options: VMController.Options(
    diskURL: URL(fileURLWithPath: args.disk),
    seedURL: args.seed.map { URL(fileURLWithPath: $0) },
    stateDir: stateDir
))

do {
    try controller.start()
} catch {
    FileHandle.standardError.write("failed to start VM: \(error.localizedDescription)\n".data(using: .utf8)!)
    exit(1)
}

guard let machine = controller.machine else { exit(1) }

if !args.windowed {
    controller.onGuestStop = { exit(0) }
    RunLoop.current.run()
    exit(0)
}

let app = NSApplication.shared
let appDelegate = ShellAppDelegate(controller: controller)
app.delegate = appDelegate
app.setActivationPolicy(.regular)

let window = ShellWindow(machine: machine, width: 1280, height: 800)
window.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)

// Proof hook for the glow: breathe for 8 seconds once the machine reports running,
// so the first boot already shows the ego-style agent-activity signal.
let showGlowProof = {
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
        window.setAgentActive(true)
        DispatchQueue.main.asyncAfter(deadline: .now() + 10) {
            window.setAgentActive(false)
        }
    }
}
controller.onStateChange = { state in
    if state == .running { showGlowProof() }
}
if machine.state == .running { showGlowProof() }

app.run()
