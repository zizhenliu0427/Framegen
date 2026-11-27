import AppKit
import Metal
import MetalFX
import VideoToolbox

enum Backend: String, CaseIterable, Identifiable {
    case videotoolbox, metalfx
    var id: Self { self }
    var title: String { self == .videotoolbox ? "VideoToolbox" : "MetalFX" }
    var supportsHDR: Bool { self == .videotoolbox && VTFrameRateConversionConfiguration.isSupported }
    var supportsLocalPlayback: Bool { supported || supportsHDR }
    var supported: Bool {
        switch self {
        case .videotoolbox: return VTLowLatencyFrameInterpolationConfiguration.isSupported
        case .metalfx:
            guard let device = MTLCreateSystemDefaultDevice() else { return false }
            return MTLFXFrameInterpolatorDescriptor.supportsDevice(device)
        }
    }
}

enum Client {
    static let contents = Bundle.main.bundleURL.appendingPathComponent("Contents")
    static let scripts = contents.appendingPathComponent("Resources/native/metalfx")
    static let checkoutExtension = Bundle.main.bundleURL.deletingLastPathComponent()
        .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("extension")
    static let searchPath = ["/opt/homebrew/bin", "/usr/local/bin", ProcessInfo.processInfo.environment["PATH"] ?? "/usr/bin:/bin"].joined(separator: ":")
    static var hasMPV: Bool {
        searchPath.split(separator: ":").contains { FileManager.default.isExecutableFile(atPath: String($0) + "/mpv") }
    }

    static func run(_ executable: URL, _ arguments: [String]) async throws -> String {
        try await Task.detached {
            let process = Process()
            process.executableURL = executable
            process.arguments = arguments
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = searchPath
            env["FRAMEGEN_MAC_FILTER_DIR"] = contents.appendingPathComponent("Frameworks").path
            process.environment = env
            let pipe = Pipe()
            process.standardError = pipe
            process.standardOutput = pipe
            process.standardInput = FileHandle.nullDevice
            try process.run()
            var tail = Data()
            while let chunk = try pipe.fileHandleForReading.read(upToCount: 8192), !chunk.isEmpty {
                tail.append(chunk)
                if tail.count > 8192 { tail.removeFirst(tail.count - 8192) }
            }
            process.waitUntilExit()
            let message = String(decoding: tail, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            guard process.terminationStatus == 0 else {
                throw NSError(domain: "Framegen", code: Int(process.terminationStatus),
                              userInfo: [NSLocalizedDescriptionKey: message.isEmpty ? "进程退出（\(process.terminationStatus)）" : message])
            }
            return message
        }.value
    }

    static func play(_ file: URL, backend: Backend, factor: String, size: String) async throws -> String {
        try await run(scripts.appendingPathComponent("play-mpv.sh"),
                      ["--" + backend.rawValue, "--" + factor, "--" + size, "--msg-level=all=error", "--", file.path])
    }

    static func registration(_ backend: Backend, directory: URL, check: Bool) async throws -> String {
        let args = [scripts.appendingPathComponent("register-edge.py").path, "--extension-dir", directory.path,
                    "--host-dir", contents.appendingPathComponent("Helpers").path, "--backend", backend.rawValue]
        return try await run(URL(fileURLWithPath: "/usr/bin/python3"), args + (check ? ["--check"] : []))
    }
}
