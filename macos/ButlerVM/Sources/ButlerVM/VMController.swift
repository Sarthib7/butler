import Foundation
import Virtualization

/// Owns one Linux virtual machine and its device configuration.
/// Slice 1 proves the full loop: boot, display, input, exec, screenshot.
final class VMController: NSObject, VZVirtualMachineDelegate {
    struct Options {
        var diskURL: URL
        var seedURL: URL?
        var stateDir: URL
        var cpuCount: Int = 4
        var memoryBytes: UInt64 = 4 * 1024 * 1024 * 1024
        var displayWidth: Int = 1280
        var displayHeight: Int = 800
    }

    let options: Options
    private(set) var machine: VZVirtualMachine?
    var onStateChange: ((VZVirtualMachine.State) -> Void)?
    var onGuestStop: (() -> Void)?

    init(options: Options) {
        self.options = options
    }

    private func makeConfiguration() throws -> VZVirtualMachineConfiguration {
        let config = VZVirtualMachineConfiguration()
        config.cpuCount = options.cpuCount
        config.memorySize = options.memoryBytes

        // EFI boot: cloud arm64 images carry grub-efi inside the disk image.
        let bootLoader = VZEFIBootLoader()
        let storeURL = options.stateDir.appendingPathComponent("efi-vars.bin")
        if !FileManager.default.fileExists(atPath: storeURL.path) {
            _ = try VZEFIVariableStore(creatingVariableStoreAt: storeURL)
        }
        bootLoader.variableStore = VZEFIVariableStore(url: storeURL)
        config.bootLoader = bootLoader

        // Root disk, read-write raw image.
        let diskAttachment = try VZDiskImageStorageDeviceAttachment(url: options.diskURL, readOnly: false)
        let disk = VZVirtioBlockDeviceConfiguration(attachment: diskAttachment)
        config.storageDevices = [disk]

        // cloud-init seed ISO, read-only.
        if let seedURL = options.seedURL {
            let seedAttachment = try VZDiskImageStorageDeviceAttachment(url: seedURL, readOnly: true)
            config.storageDevices.append(VZVirtioBlockDeviceConfiguration(attachment: seedAttachment))
        }

        // NAT networking: the guest reaches the internet, the host reaches the guest.
        let network = VZVirtioNetworkDeviceConfiguration()
        network.attachment = VZNATNetworkDeviceAttachment()
        config.networkDevices = [network]

        // virtio-gpu display with one scanout. The guest kernel has the driver built in.
        let graphics = VZVirtioGraphicsDeviceConfiguration()
        graphics.scanouts = [
            VZVirtioGraphicsScanoutConfiguration(widthInPixels: options.displayWidth, heightInPixels: options.displayHeight)
        ]
        config.graphicsDevices = [graphics]

        // USB input devices so the VZ view can forward host keyboard and mouse.
        config.keyboards = [VZUSBKeyboardConfiguration()]
        config.pointingDevices = [VZUSBScreenCoordinatePointingDeviceConfiguration()]

        // Serial console to a log file: boot output and cloud-init status land here.
        let serialLogURL = options.stateDir.appendingPathComponent("serial.log")
        if !FileManager.default.fileExists(atPath: serialLogURL.path) {
            FileManager.default.createFile(atPath: serialLogURL.path, contents: nil)
        }
        let serialPort = VZVirtioConsoleDeviceSerialPortConfiguration()
        serialPort.attachment = try VZFileSerialPortAttachment(url: serialLogURL, append: true)
        config.serialPorts = [serialPort]

        config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]

        // virtio-vsock: the future guest-agent channel. Free to declare now.
        config.socketDevices = [VZVirtioSocketDeviceConfiguration()]

        try config.validate()
        return config
    }

    func start() throws {
        let config = try makeConfiguration()
        let machine = VZVirtualMachine(configuration: config)
        machine.delegate = self
        self.machine = machine
        machine.start { result in
            switch result {
            case .success:
                NSLog("ButlerVM: machine started")
            case .failure(let error):
                FileHandle.standardError.write("ButlerVM: start failed: \(error.localizedDescription)\n".data(using: .utf8)!)
                exit(1)
            }
        }
    }

    func stop() {
        guard let machine else { return }
        if machine.canStop {
            machine.stop { error in
                if let error { NSLog("ButlerVM: stop error: \(error.localizedDescription)") }
            }
        }
    }

    func virtualMachine(_ virtualMachine: VZVirtualMachine, didChangeState state: VZVirtualMachine.State) {
        NSLog("ButlerVM: state \(state.rawValue)")
        onStateChange?(state)
    }

    func guestDidStop(_ virtualMachine: VZVirtualMachine) {
        NSLog("ButlerVM: guest stopped")
        onGuestStop?()
    }

    func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
        NSLog("ButlerVM: stopped with error: \(error.localizedDescription)")
    }
}
