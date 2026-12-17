// io-vm-darwin: minimal Apple Virtualization.framework launcher for Io's Linux VM on macOS 13+ (Apple Silicon & Intel).
// Compiled on macOS during install:
//   swiftc -O -framework Virtualization -o tools/io-vm-darwin tools/io-vm-darwin.swift
//   codesign --sign - --entitlements tools/io-vm-darwin.entitlements --force tools/io-vm-darwin
//
// Usage:
//   io-vm-darwin --disk disk.raw --opt opt.img --shared shared.img --efi efi-vars.bin \
//     --vsock vsock.sock --cpus 4 --memory-mb 4096 [--net-fd 3] [--console console.log]
// Reads JSON lines on stdin: {"op":"balloon","bytes":N} | {"op":"stop"}
// Writes JSON lines on stdout: {"state":"running"} | {"state":"stopped","error":"..."}
import Foundation
import Virtualization

struct Config {
  var disk = ""
  var opt = ""
  var shared = ""
  var efi = ""
  var vsock = ""
  var console = ""
  var cpus = 2
  var memoryMB: UInt64 = 2048
  var netFD: Int32 = -1
}

func emit(_ obj: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: obj),
     let line = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
  }
}

func fail(_ msg: String) -> Never {
  emit(["state": "stopped", "error": msg])
  exit(1)
}

func parseArgs() -> Config {
  var c = Config()
  let a = CommandLine.arguments
  var i = 1
  while i < a.count {
    let k = a[i]
    guard i + 1 < a.count else { fail("missing value for \(k)") }
    let v = a[i + 1]
    switch k {
    case "--disk": c.disk = v
    case "--opt": c.opt = v
    case "--shared": c.shared = v
    case "--efi": c.efi = v
    case "--vsock": c.vsock = v
    case "--console": c.console = v
    case "--cpus": c.cpus = max(1, Int(v) ?? 2)
    case "--memory-mb": c.memoryMB = max(512, UInt64(v) ?? 2048)
    case "--net-fd": c.netFD = Int32(v) ?? -1
    default: fail("unknown option \(k)")
    }
    i += 2
  }
  if c.disk.isEmpty || c.opt.isEmpty || c.shared.isEmpty || c.efi.isEmpty || c.vsock.isEmpty {
    fail("required: --disk --opt --shared --efi --vsock")
  }
  return c
}

@available(macOS 13.0, *)
final class Delegate: NSObject, VZVirtualMachineDelegate {
  func guestDidStop(_ virtualMachine: VZVirtualMachine) {
    emit(["state": "stopped"])
    exit(0)
  }
  func virtualMachine(_ virtualMachine: VZVirtualMachine, didStopWithError error: Error) {
    emit(["state": "stopped", "error": error.localizedDescription])
    exit(1)
  }
}

@available(macOS 13.0, *)
func attachBlock(_ path: String, readOnly: Bool) throws -> VZVirtioBlockDeviceConfiguration {
  let att = try VZDiskImageStorageDeviceAttachment(url: URL(fileURLWithPath: path), readOnly: readOnly)
  return VZVirtioBlockDeviceConfiguration(attachment: att)
}

guard #available(macOS 13.0, *) else {
  fail("Io's macOS VM requires macOS 13 or newer")
}

let cfg = parseArgs()
let vmCfg = VZVirtualMachineConfiguration()
vmCfg.cpuCount = min(max(cfg.cpus, VZVirtualMachineConfiguration.minimumAllowedCPUCount), VZVirtualMachineConfiguration.maximumAllowedCPUCount)
let memBytes = cfg.memoryMB * 1024 * 1024
vmCfg.memorySize = min(max(memBytes, VZVirtualMachineConfiguration.minimumAllowedMemorySize), VZVirtualMachineConfiguration.maximumAllowedMemorySize)

let platform = VZGenericPlatformConfiguration()
vmCfg.platform = platform

let efiURL = URL(fileURLWithPath: cfg.efi)
let boot = VZEFIBootLoader()
do {
  if FileManager.default.fileExists(atPath: cfg.efi) {
    boot.variableStore = VZEFIVariableStore(url: efiURL)
  } else {
    boot.variableStore = try VZEFIVariableStore(creatingVariableStoreAt: efiURL)
  }
} catch {
  fail("EFI variable store error: \(error.localizedDescription)")
}
vmCfg.bootLoader = boot

do {
  vmCfg.storageDevices = [
    try attachBlock(cfg.disk, readOnly: false),
    try attachBlock(cfg.opt, readOnly: true),
    try attachBlock(cfg.shared, readOnly: false),
  ]
} catch {
  fail("disk attach error: \(error.localizedDescription)")
}

// Network: fail-closed unless explicit gateway socketpair fd is handed in (prevents unguarded LAN access).
if cfg.netFD >= 0 {
  let net = VZVirtioNetworkDeviceConfiguration()
  net.attachment = VZFileHandleNetworkDeviceAttachment(fileHandle: FileHandle(fileDescriptor: cfg.netFD, closeOnDealloc: true))
  net.macAddress = VZMACAddress(string: "02:69:6f:00:00:01")!
  vmCfg.networkDevices = [net]
}

// Console serial output to console log file (if supplied).
if !cfg.console.isEmpty {
  FileManager.default.createFile(atPath: cfg.console, contents: nil, attributes: [.posixPermissions: 0o600])
  if let fh = FileHandle(forWritingAtPath: cfg.console) {
    let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
    serial.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: nil, fileHandleForWriting: fh)
    vmCfg.serialPorts = [serial]
  }
}

let vsock = VZVirtioSocketDeviceConfiguration()
vmCfg.socketDevices = [vsock]
vmCfg.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
vmCfg.memoryBalloonDevices = [VZVirtioTraditionalMemoryBalloonDeviceConfiguration()]

do {
  try vmCfg.validate()
} catch {
  fail("invalid VM configuration: \(error.localizedDescription)")
}

let queue = DispatchQueue(label: "io.vm")
let vm = VZVirtualMachine(configuration: vmCfg, queue: queue)
let delegate = Delegate()
vm.delegate = delegate

// Expose Unix socket bridging `CONNECT <port>\n` (same wire format as Cloud Hypervisor vsock.sock) to guest vsock.
func startVsockBridge(path: String, device: VZVirtioSocketDevice) {
  unlink(path)
  let sfd = socket(AF_UNIX, SOCK_STREAM, 0)
  guard sfd >= 0 else { fail("vsock socket() failed") }
  var addr = sockaddr_un()
  addr.sun_family = sa_family_t(AF_UNIX)
  let bytes = path.utf8CString
  guard bytes.count <= MemoryLayout.size(ofValue: addr.sun_path) else { fail("vsock path too long") }
  withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
    ptr.withMemoryRebound(to: CChar.self, capacity: bytes.count) { dst in
      for (i, b) in bytes.enumerated() { dst[i] = b }
    }
  }
  let len = socklen_t(MemoryLayout<sockaddr_un>.size)
  let rc = withUnsafePointer(to: &addr) { ptr in
    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(sfd, $0, len) }
  }
  guard rc == 0 else { fail("vsock bind() failed") }
  chmod(path, 0o600)
  guard listen(sfd, 128) == 0 else { fail("vsock listen() failed") }

  DispatchQueue.global(qos: .userInitiated).async {
    while true {
      let cfd = accept(sfd, nil, nil)
      if cfd < 0 { continue }
      DispatchQueue.global(qos: .userInitiated).async {
        var line = Data()
        var ch: UInt8 = 0
        while line.count < 64 && read(cfd, &ch, 1) == 1 {
          if ch == 10 { break }
          line.append(ch)
        }
        guard let text = String(data: line, encoding: .utf8),
              text.hasPrefix("CONNECT "),
              let port = UInt32(text.dropFirst(8).trimmingCharacters(in: .whitespacesAndNewlines)) else {
          close(cfd)
          return
        }
        queue.async {
          device.connect(toPort: port) { result in
            switch result {
            case .failure:
              close(cfd)
            case .success(let conn):
              let ok = "OK \(port)\n".data(using: .utf8)!
              _ = ok.withUnsafeBytes { write(cfd, $0.baseAddress!, ok.count) }
              let vfd = conn.fileDescriptor
              let pump = { (src: Int32, dst: Int32, done: @escaping () -> Void) in
                DispatchQueue.global().async {
                  var buf = [UInt8](repeating: 0, count: 32768)
                  while true {
                    let n = read(src, &buf, buf.count)
                    if n <= 0 { break }
                    var off = 0
                    while off < n {
                      let w = buf.withUnsafeBytes { write(dst, $0.baseAddress!.advanced(by: off), n - off) }
                      if w <= 0 { off = -1; break }
                      off += w
                    }
                    if off < 0 { break }
                  }
                  shutdown(dst, SHUT_WR)
                  done()
                }
              }
              let group = DispatchGroup()
              group.enter(); pump(cfd, vfd) { group.leave() }
              group.enter(); pump(vfd, cfd) { group.leave() }
              group.notify(queue: DispatchQueue.global()) {
                close(cfd)
                conn.close()
              }
            }
          }
        }
      }
    }
  }
}

queue.async {
  vm.start { result in
    switch result {
    case .failure(let err):
      fail("vm start failed: \(err.localizedDescription)")
    case .success:
      if let dev = vm.socketDevices.first as? VZVirtioSocketDevice {
        startVsockBridge(path: cfg.vsock, device: dev)
      }
      emit(["state": "running"])
    }
  }
}

// Control loop on stdin
DispatchQueue.global().async {
  while let line = readLine() {
    guard let data = line.data(using: .utf8),
          let m = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let op = m["op"] as? String else { continue }
    if op == "stop" {
      queue.async {
        vm.stop { _ in
          emit(["state": "stopped"])
          exit(0)
        }
      }
    } else if op == "balloon", let target = m["bytes"] as? UInt64 {
      queue.async {
        if let b = vm.memoryBalloonDevices.first as? VZVirtioTraditionalMemoryBalloonDevice {
          b.targetVirtualMachineMemorySize = max(VZVirtualMachineConfiguration.minimumAllowedMemorySize, memBytes > target ? memBytes - target : 0)
        }
      }
    }
  }
  queue.async { vm.stop { _ in exit(0) } }
}

dispatchMain()
