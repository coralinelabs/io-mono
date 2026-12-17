// io-vz: Native macOS Virtualization.framework VMM helper for Io Workspaces (Apple Silicon & Intel Macs).
// Zero root, zero restricted vmnet entitlement (uses standard com.apple.security.virtualization only!).
// Speaks the EXACT same host vsock Unix socket protocol (`CONNECT <port>\n` -> `OK <cid>\n`) as Cloud Hypervisor,
// so Io's static C `io-guest` / `io-guest-aarch64` works identically across Linux and macOS!
//
// Build: swiftc -O -parse-as-library tools/io-vz.swift -framework Virtualization -framework Foundation -o tools/io-vz
// Sign:  codesign --force --sign - --entitlements tools/io-vz.entitlements tools/io-vz

import Foundation
import Virtualization

struct Config {
    var cpus: Int = 2
    var memoryBytes: UInt64 = 2 * 1024 * 1024 * 1024
    var diskPath: String = ""
    var optPath: String = ""
    var sharedPath: String = ""
    var seedPath: String? = nil
    var efiStorePath: String = ""
    var kernelPath: String? = nil
    var initramfsPath: String? = nil
    var cmdline: String = "console=hvc0 root=/dev/vda1 rw"
    var vsockPath: String = ""
    var ctlPath: String = ""
    var netFd: Int32? = nil
    var macAddress: String = "02:10:00:00:00:01"
    var restoreStatePath: String? = nil
}

func parseArgs() -> Config {
    var c = Config()
    let args = Array(CommandLine.arguments.dropFirst())
    var i = 0
    while i < args.count {
        let k = args[i]
        let next = { () -> String in
            i += 1
            guard i < args.count else { fputs("io-vz: missing value for \(k)\n", stderr); exit(2) }
            return args[i]
        }
        switch k {
        case "--cpus": c.cpus = Int(next()) ?? 2
        case "--memory-mb": c.memoryBytes = (UInt64(next()) ?? 2048) * 1024 * 1024
        case "--disk": c.diskPath = next()
        case "--opt": c.optPath = next()
        case "--shared": c.sharedPath = next()
        case "--seed": c.seedPath = next()
        case "--efi-store": c.efiStorePath = next()
        case "--kernel": c.kernelPath = next()
        case "--initramfs": c.initramfsPath = next()
        case "--cmdline": c.cmdline = next()
        case "--vsock": c.vsockPath = next()
        case "--ctl": c.ctlPath = next()
        case "--net-fd": c.netFd = Int32(next())
        case "--mac": c.macAddress = next()
        case "--restore": c.restoreStatePath = next()
        default:
            fputs("io-vz: unknown flag \(k)\n", stderr)
            exit(2)
        }
        i += 1
    }
    return c
}

/// Bridges a host Unix domain socket (`CONNECT <port>\n` -> `OK 3\n`) directly onto VZVirtioSocketDevice.
final class VsockBridge {
    let device: VZVirtioSocketDevice
    let queue: DispatchQueue
    let path: String
    var listenFd: Int32 = -1

    init(device: VZVirtioSocketDevice, path: String, queue: DispatchQueue) {
        self.device = device
        self.path = path
        self.queue = queue
    }

    func start() throws {
        unlink(path)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = path.utf8CString
        guard bytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else {
            close(fd); throw NSError(domain: "io-vz", code: 1, userInfo: [NSLocalizedDescriptionKey: "vsock path too long"])
        }
        withUnsafeMutableBytes(of: &addr.sun_path) { dst in
            bytes.withUnsafeBytes { src in dst.copyBytes(from: src) }
        }
        let res = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard res == 0, listen(fd, 64) == 0 else {
            let e = errno; close(fd); throw NSError(domain: NSPOSIXErrorDomain, code: Int(e))
        }
        chmod(path, 0o600)
        listenFd = fd

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while let self = self, self.listenFd >= 0 {
                let cfd = accept(self.listenFd, nil, nil)
                if cfd < 0 { continue }
                DispatchQueue.global(qos: .userInitiated).async { self.handleClient(cfd) }
            }
        }
    }

    private func handleClient(_ cfd: Int32) {
        var line = Data()
        var ch: UInt8 = 0
        while line.count < 64 {
            let n = read(cfd, &ch, 1)
            if n <= 0 { close(cfd); return }
            if ch == 10 { break }
            line.append(ch)
        }
        guard let str = String(data: line, encoding: .utf8),
              str.hasPrefix("CONNECT "),
              let port = UInt32(str.dropFirst(8).trimmingCharacters(in: .whitespacesAndNewlines)) else {
            close(cfd); return
        }
        queue.async {
            self.device.connect(toPort: port) { result in
                switch result {
                case .failure:
                    close(cfd)
                case .success(let conn):
                    let ok = "OK 3\n"
                    _ = ok.withCString { write(cfd, $0, strlen($0)) }
                    self.splice(hostFd: cfd, vzConn: conn)
                }
            }
        }
    }

    private func splice(hostFd: Int32, vzConn: VZVirtioSocketConnection) {
        let guestFd = vzConn.fileDescriptor
        let group = DispatchGroup()
        let copy = { (from: Int32, to: Int32) in
            var buf = [UInt8](repeating: 0, count: 65536)
            while true {
                let n = read(from, &buf, buf.count)
                if n <= 0 { break }
                var off = 0
                while off < n {
                    let w = buf.withUnsafeBytes { write(to, $0.baseAddress!.advanced(by: off), n - off) }
                    if w <= 0 { break }
                    off += w
                }
            }
            shutdown(to, SHUT_WR)
        }
        group.enter()
        DispatchQueue.global(qos: .userInitiated).async { copy(hostFd, guestFd); group.leave() }
        group.enter()
        DispatchQueue.global(qos: .userInitiated).async { copy(guestFd, hostFd); group.leave() }
        group.notify(queue: .global()) {
            close(hostFd)
            vzConn.close()
        }
    }

    func stop() {
        if listenFd >= 0 { close(listenFd); listenFd = -1 }
        unlink(path)
    }
}

/// Control socket for pause/resume/snapshot/stop JSON lines from `macos-vz.ts`.
final class ControlServer {
    let vm: VZVirtualMachine
    let queue: DispatchQueue
    let path: String
    var listenFd: Int32 = -1

    init(vm: VZVirtualMachine, path: String, queue: DispatchQueue) {
        self.vm = vm
        self.path = path
        self.queue = queue
    }

    func start() throws {
        unlink(path)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno)) }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = path.utf8CString
        withUnsafeMutableBytes(of: &addr.sun_path) { dst in
            bytes.withUnsafeBytes { src in dst.copyBytes(from: src) }
        }
        let res = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard res == 0, listen(fd, 16) == 0 else {
            let e = errno; close(fd); throw NSError(domain: NSPOSIXErrorDomain, code: Int(e))
        }
        chmod(path, 0o600)
        listenFd = fd
        DispatchQueue.global(qos: .utility).async { [weak self] in
            while let self = self, self.listenFd >= 0 {
                let cfd = accept(self.listenFd, nil, nil)
                if cfd < 0 { continue }
                self.handle(cfd)
            }
        }
    }

    private func respond(_ fd: Int32, _ obj: [String: Any]) {
        if let d = try? JSONSerialization.data(withJSONObject: obj), var s = String(data: d, encoding: .utf8) {
            s += "\n"
            _ = s.withCString { write(fd, $0, strlen($0)) }
        }
        close(fd)
    }

    private func handle(_ fd: Int32) {
        var buf = [UInt8](repeating: 0, count: 4096)
        let n = read(fd, &buf, buf.count)
        guard n > 0,
              let json = try? JSONSerialization.jsonObject(with: Data(buf[0..<n])) as? [String: Any],
              let op = json["op"] as? String else {
            respond(fd, ["ok": false, "error": "invalid request"])
            return
        }
        queue.async {
            switch op {
            case "pause":
                self.vm.pause { err in
                    self.respond(fd, err == nil ? ["ok": true] : ["ok": false, "error": err!.localizedDescription])
                }
            case "resume":
                self.vm.resume { err in
                    self.respond(fd, err == nil ? ["ok": true] : ["ok": false, "error": err!.localizedDescription])
                }
            case "snapshot":
                guard let dest = json["path"] as? String else {
                    self.respond(fd, ["ok": false, "error": "missing path"]); return
                }
                if #available(macOS 14.0, *) {
                    self.vm.saveMachineStateTo(url: URL(fileURLWithPath: dest)) { err in
                        self.respond(fd, err == nil ? ["ok": true] : ["ok": false, "error": err!.localizedDescription])
                    }
                } else {
                    self.respond(fd, ["ok": false, "error": "VM state snapshots require macOS 14+"])
                }
            case "stop":
                self.vm.stop { err in
                    self.respond(fd, err == nil ? ["ok": true] : ["ok": false, "error": err!.localizedDescription])
                    exit(0)
                }
            default:
                self.respond(fd, ["ok": false, "error": "unknown op"])
            }
        }
    }
}

@main
struct IoVzMain {
    static func main() {
        let cfg = parseArgs()
        let vmQueue = DispatchQueue(label: "io.vz")

        let vz = VZVirtualMachineConfiguration()
        vz.cpuCount = max(VZVirtualMachineConfiguration.minimumAllowedCPUCount,
                          min(cfg.cpus, VZVirtualMachineConfiguration.maximumAllowedCPUCount))
        vz.memorySize = max(VZVirtualMachineConfiguration.minimumAllowedMemorySize,
                            min(cfg.memoryBytes, VZVirtualMachineConfiguration.maximumAllowedMemorySize))

        // Boot loader: direct Linux kernel OR standard UEFI (for stock Debian/Ubuntu/Fedora/Alpine cloud images!)
        if let kernel = cfg.kernelPath {
            let boot = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: kernel))
            if let initrd = cfg.initramfsPath { boot.initialRamdiskURL = URL(fileURLWithPath: initrd) }
            boot.commandLine = cfg.cmdline
            vz.bootLoader = boot
        } else {
            let efi = VZEFIBootLoader()
            let storeUrl = URL(fileURLWithPath: cfg.efiStorePath)
            if FileManager.default.fileExists(atPath: cfg.efiStorePath) {
                efi.variableStore = VZEFIVariableStore(url: storeUrl)
            } else {
                efi.variableStore = try! VZEFIVariableStore(creatingVariableStoreAt: storeUrl)
            }
            vz.bootLoader = efi
            vz.platform = VZGenericPlatformConfiguration()
        }

        // Virtio block devices: root disk, read-only /opt/io, /shared, optional cloud-init seed
        func attachDisk(_ path: String, readOnly: Bool) throws -> VZVirtioBlockDeviceConfiguration {
            let att = try VZDiskImageStorageDeviceAttachment(url: URL(fileURLWithPath: path), readOnly: readOnly)
            return VZVirtioBlockDeviceConfiguration(attachment: att)
        }
        var disks: [VZStorageDeviceConfiguration] = []
        disks.append(try! attachDisk(cfg.diskPath, readOnly: false))
        if !cfg.optPath.isEmpty { disks.append(try! attachDisk(cfg.optPath, readOnly: true)) }
        if !cfg.sharedPath.isEmpty { disks.append(try! attachDisk(cfg.sharedPath, readOnly: false)) }
        if let seed = cfg.seedPath, !seed.isEmpty { disks.append(try! attachDisk(seed, readOnly: true)) }
        vz.storageDevices = disks

        // Virtio network: user-space socketpair fd (zero root / zero vmnet entitlement!) OR NAT fallback
        let net = VZVirtioNetworkDeviceConfiguration()
        if let mac = VZMACAddress(string: cfg.macAddress) { net.macAddress = mac }
        if let fd = cfg.netFd {
            net.attachment = VZFileHandleNetworkDeviceAttachment(fileHandle: FileHandle(fileDescriptor: fd, closeOnDealloc: false))
        } else {
            net.attachment = VZNATNetworkDeviceAttachment()
        }
        vz.networkDevices = [net]

        // Virtio serial console -> host stdout
        let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
        serial.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: nil, fileHandleForWriting: FileHandle.standardOutput)
        vz.serialPorts = [serial]

        // Virtio entropy + Virtio socket (vsock) for io-guest!
        vz.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
        vz.socketDevices = [VZVirtioSocketDeviceConfiguration()]

        do {
            try vz.validate()
        } catch {
            fputs("io-vz: invalid VM config: \(error)\n", stderr)
            exit(1)
        }

        let vm = VZVirtualMachine(configuration: vz, queue: vmQueue)
        var vsockBridge: VsockBridge?
        var ctlServer: ControlServer?

        vmQueue.async {
            let onStarted: (Result<Void, Error>) -> Void = { result in
                switch result {
                case .failure(let err):
                    fputs("io-vz: failed to start VM: \(err)\n", stderr)
                    exit(1)
                case .success:
                    if !cfg.vsockPath.isEmpty, let sockDev = vm.socketDevices.first as? VZVirtioSocketDevice {
                        let bridge = VsockBridge(device: sockDev, path: cfg.vsockPath, queue: vmQueue)
                        try? bridge.start()
                        vsockBridge = bridge
                    }
                    if !cfg.ctlPath.isEmpty {
                        let ctl = ControlServer(vm: vm, path: cfg.ctlPath, queue: vmQueue)
                        try? ctl.start()
                        ctlServer = ctl
                    }
                    fputs("io-vz: VM running\n", stderr)
                }
            }

            if let restore = cfg.restoreStatePath, #available(macOS 14.0, *) {
                vm.restoreMachineStateFrom(url: URL(fileURLWithPath: restore)) { err in
                    if let err = err { onStarted(.failure(err)); return }
                    vm.resume { rErr in
                        if let rErr = rErr { onStarted(.failure(rErr)) } else { onStarted(.success(())) }
                    }
                }
            } else {
                vm.start(completionHandler: onStarted)
            }
        }

        _ = vsockBridge
        _ = ctlServer
        dispatchMain()
    }
}
