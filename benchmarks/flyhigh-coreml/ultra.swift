import CoreML
import Foundation
import Metal

// ultra MODEL.mlpackage KERNELS.metal FIRST.rgba LAST.rgba WORK ne|gpu bilinear|bicubic RUNS
let args = CommandLine.arguments
guard args.count == 9, ["ne", "gpu"].contains(args[6]), ["bilinear", "bicubic"].contains(args[7]),
      let runs = Int(args[8]), runs > 0 else {
    fatalError("Expected MODEL.mlpackage KERNELS.metal FIRST.rgba LAST.rgba WORK ne|gpu bilinear|bicubic RUNS")
}
let work = URL(fileURLWithPath: args[5], isDirectory: true)
try FileManager.default.createDirectory(at: work, withIntermediateDirectories: true)
let device = MTLCreateSystemDefaultDevice()!
let queue = device.makeCommandQueue()!
let library = try device.makeLibrary(source: String(contentsOfFile: args[2], encoding: .utf8), options: nil)
func pipeline(_ name: String) throws -> MTLComputePipelineState {
    try device.makeComputePipelineState(function: library.makeFunction(name: name)!)
}
let halfSize = try pipeline("halfSize"), quarterSize = try pipeline("quarterSize"), render = try pipeline("renderPhase")
let config = MLModelConfiguration()
config.computeUnits = args[6] == "ne" ? .cpuAndNeuralEngine : .cpuAndGPU
let compiled = try MLModel.compileModel(at: URL(fileURLWithPath: args[1]))
defer { try? FileManager.default.removeItem(at: compiled) }
let model = try MLModel(contentsOf: compiled, configuration: config)
let width = 3840, height = 2160, qWidth = 480, qHeight = 272

func texture(_ format: MTLPixelFormat, _ w: Int, _ h: Int, shared: Bool = false) -> MTLTexture {
    let desc = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: format, width: w, height: h, mipmapped: false)
    desc.storageMode = shared ? .shared : .private
    desc.usage = [.shaderRead, .shaderWrite]
    return device.makeTexture(descriptor: desc)!
}
func loadFrame(_ path: String) throws -> MTLTexture {
    let bytes = try Data(contentsOf: URL(fileURLWithPath: path))
    precondition(bytes.count == width * height * 4, "Expected 3840x2160 RGBA8")
    let tex = texture(.rgba8Unorm, width, height, shared: true)
    bytes.withUnsafeBytes {
        tex.replace(region: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0, withBytes: $0.baseAddress!,
                    bytesPerRow: width * 4)
    }
    return tex
}
let sources = try [loadFrame(args[3]), loadFrame(args[4])]
let downscaled = sources.map { _ in texture(.rgba16Float, 1920, 1088) }
let phases: [Float] = [0.25, 0.5, 0.75]
let outputs = phases.map { _ in texture(.rgba8Unorm, width, height, shared: true) }
func tensor(_ channels: Int) throws -> (buffer: MTLBuffer, array: MLMultiArray) {
    let plane = qWidth * qHeight
    let buffer = device.makeBuffer(length: channels * plane * 2, options: .storageModeShared)!
    let array = try MLMultiArray(dataPointer: buffer.contents(), shape: [1, channels, qHeight, qWidth].map(NSNumber.init),
                                 dataType: .float16, strides: [channels * plane, plane, qWidth, 1].map(NSNumber.init),
                                 deallocator: { _ in _ = buffer })
    return (buffer, array)
}
let inputs = try [tensor(3), tensor(3)]
let maps = try [tensor(4), tensor(3), tensor(3)]
let names = ["flow", "vis", "residual"]
let features = try MLDictionaryFeatureProvider(dictionary: ["aq": inputs[0].array, "bq": inputs[1].array])
let options = MLPredictionOptions()
options.outputBackings = Dictionary(uniqueKeysWithValues: zip(names, maps.map(\.array)))

func dispatch(_ cb: MTLCommandBuffer, _ kernel: MTLComputePipelineState, _ w: Int, _ h: Int,
              _ encode: (MTLComputeCommandEncoder) -> Void) {
    let encoder = cb.makeComputeCommandEncoder()!
    encoder.setComputePipelineState(kernel)
    encode(encoder)
    encoder.dispatchThreads(MTLSize(width: w, height: h, depth: 1),
                            threadsPerThreadgroup: MTLSize(width: 8, height: 8, depth: 1))
    encoder.endEncoding()
}
func complete(_ cb: MTLCommandBuffer) throws -> Double {
    cb.commit()
    cb.waitUntilCompleted()
    if let error = cb.error { throw error }
    return (cb.gpuEndTime - cb.gpuStartTime) * 1000
}
func clockMs() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e6 }
var cubic: UInt32 = args[7] == "bicubic" ? 1 : 0
func runPair() throws -> [String: Double] {
    let start = clockMs()
    let prep = queue.makeCommandBuffer()!
    for i in sources.indices {
        dispatch(prep, halfSize, 1920, 1088) {
            $0.setTexture(sources[i], index: 0)
            $0.setTexture(downscaled[i], index: 1)
        }
        dispatch(prep, quarterSize, qWidth, qHeight) {
            $0.setTexture(downscaled[i], index: 0)
            $0.setBuffer(inputs[i].buffer, offset: 0, index: 0)
        }
    }
    let prepGPU = try complete(prep)
    let inferStart = clockMs()
    let prediction = try model.prediction(from: features, options: options)
    for (i, name) in names.enumerated() {
        guard let returned = prediction.featureValue(for: name)?.multiArrayValue else {
            fatalError("Missing prediction for \(name)")
        }
        // The framework can decline an output backing. Never render a stale buffer.
        returned.withUnsafeBytes { bytes in
            precondition(bytes.baseAddress == UnsafeRawPointer(maps[i].buffer.contents()),
                         "Core ML declined the \(name) backing")
        }
    }
    let inferred = clockMs()
    let draws = queue.makeCommandBuffer()!
    for (i, phase) in phases.enumerated() {
        var t = phase
        dispatch(draws, render, width, height) {
            $0.setTexture(sources[0], index: 0)
            $0.setTexture(sources[1], index: 1)
            $0.setTexture(outputs[i], index: 2)
            for j in maps.indices { $0.setBuffer(maps[j].buffer, offset: 0, index: j) }
            $0.setBytes(&t, length: 4, index: 3)
            $0.setBytes(&cubic, length: 4, index: 4)
        }
    }
    let drawsGPU = try complete(draws)
    return ["pair_wall_ms": clockMs() - start, "model_wall_ms": inferred - inferStart,
            "prep_gpu_ms": prepGPU, "three_renders_gpu_ms": drawsGPU]
}
for _ in 0..<8 { _ = try autoreleasepool { try runPair() } }
var samples = [[String: Double]]()
for _ in 0..<runs { samples.append(try autoreleasepool { try runPair() }) }
let prefix = "4k-\(args[6])-\(args[7])"
let result: [String: Any] = ["device": device.name, "units": args[6], "sampler": args[7], "samples": samples,
                             "warmups": 8, "input_size": [width, height], "phases": phases]
try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys])
    .write(to: work.appendingPathComponent("\(prefix).json"))
for (i, tex) in outputs.enumerated() {
    var bytes = Data(count: width * height * 4)
    bytes.withUnsafeMutableBytes {
        tex.getBytes($0.baseAddress!, bytesPerRow: width * 4, from: MTLRegionMake2D(0, 0, width, height), mipmapLevel: 0)
    }
    try bytes.write(to: work.appendingPathComponent("\(prefix)-\(i).rgba"))
}
