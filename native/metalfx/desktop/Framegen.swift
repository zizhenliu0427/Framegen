import SwiftUI
import Metal
import UniformTypeIdentifiers

@main
struct FramegenApp: App {
    var body: some Scene {
        Window("Framegen", id: "main") { ContentView() }
            .defaultSize(width: 800, height: 510)
    }
}

private enum Page: String, CaseIterable, Identifiable {
    case local = "本地视频", edge = "浏览器扩展"
    var id: Self { self }
    var symbol: String { self == .local ? "play.rectangle" : "globe" }
}

private struct ContentView: View {
    @State private var page: Page? = .local
    @AppStorage("backend") private var backend = Backend.videotoolbox.supportsLocalPlayback ? Backend.videotoolbox : .metalfx
    @AppStorage("factor") private var factor = "auto"
    @AppStorage("workSize") private var workSize = "1080p"
    @AppStorage("extensionDirectory") private var directory = Client.checkoutExtension.path
    @State private var playing: String?
    @State private var playbackMessage = ""
    @State private var registration = ""
    @State private var registering = false
    @State private var refresh = 0
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        NavigationSplitView {
            List(Page.allCases, selection: $page) { item in
                Label(item.rawValue, systemImage: item.symbol).tag(item)
            }
            .navigationTitle("Framegen")
            .navigationSplitViewColumnWidth(min: 155, ideal: 175, max: 230)
        } detail: {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    if page == .edge { edge } else { local }
                }
                .frame(maxWidth: 630, alignment: .leading)
                .padding(28)
                .frame(maxWidth: .infinity)
            }
            .navigationTitle((page ?? .local).rawValue)
        }
        .frame(minWidth: 660, minHeight: 420)
        .onChange(of: backend) { _, choice in
            if choice == .videotoolbox && workSize == "native" { workSize = "1080p" }
        }
        .onChange(of: scenePhase) { _, value in if value == .active { refresh += 1 } }
        .task(id: [page?.rawValue ?? "", backend.rawValue, directory, String(refresh)]) {
            guard page == .edge else { return }
            registration = ""
            guard FileManager.default.fileExists(atPath: directory + "/manifest.json") else {
                registration = "请选择 Edge 已加载的 Framegen 扩展目录。"
                return
            }
            do {
                let state = try await Client.registration(backend, directory: URL(fileURLWithPath: directory), check: true)
                if !Task.isCancelled { registration = state }
            } catch {
                if !Task.isCancelled { registration = error.localizedDescription }
            }
        }
    }

    private var backendPicker: some View {
        Picker("补帧方式", selection: $backend) {
            ForEach(Backend.allCases) { Text($0.title).tag($0) }
        }
        .pickerStyle(.segmented)
    }

    @ViewBuilder private var local: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(MTLCreateSystemDefaultDevice()?.name ?? "未检测到 Metal GPU", systemImage: "gpu")
                .font(.headline)
            let formats = [backend.supported ? "8 位 SDR" : nil, backend.supportsHDR ? "HDR10（PQ）、HLG" : nil]
                .compactMap { $0 }.joined(separator: "、")
            Text(backend.supportsLocalPlayback ? "\(backend.title) · 逐行 \(formats)" : "此设备无法使用 \(backend.title) 插帧。")
                .foregroundStyle(.secondary)
        }
        VStack(alignment: .leading, spacing: 18) {
            backendPicker
            Divider()
            Picker("输出倍率", selection: $factor) {
                Text("自动").tag("auto")
                Text("2×").tag("2x")
                Text("4×").tag("4x")
            }.pickerStyle(.segmented)
            Picker("插帧工作尺寸", selection: $workSize) {
                Text("720p").tag("720p")
                Text("1080p").tag("1080p")
                if backend == .metalfx { Text("原尺寸").tag("native") }
            }
            if factor == "auto" {
                Text("自动模式按片源帧率、屏幕刷新率和播放负载调整倍率与工作尺寸。")
                    .font(.callout).foregroundStyle(.secondary)
            }
        }
        .disabled(playing != nil)
        .padding(20).glassEffect(.regular, in: .rect(cornerRadius: 16))

        Button { chooseVideo() } label: { Label("选择视频，用 mpv 播放", systemImage: "play.fill") }
            .buttonStyle(.glassProminent).controlSize(.large)
            .disabled(playing != nil || !backend.supportsLocalPlayback || !Client.hasMPV)
        if !Client.hasMPV { Text("请安装支持 VapourSynth 的 mpv。").foregroundStyle(.secondary) }
        if let playing { Text("正在播放  \(playing)") }
        if !playbackMessage.isEmpty { Text(playbackMessage).textSelection(.enabled) }
    }

    private func chooseVideo() {
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        playing = url.lastPathComponent
        playbackMessage = ""
        Task {
            defer { playing = nil }
            do { playbackMessage = try await Client.play(url, backend: backend, factor: factor, size: workSize) }
            catch { playbackMessage = error.localizedDescription }
        }
    }

    @ViewBuilder private var edge: some View {
        VStack(alignment: .leading, spacing: 16) {
            backendPicker
            Divider()
            LabeledContent("本机主机", value: statusText)
            LabeledContent("扩展目录") {
                Text(directory).truncationMode(.middle).lineLimit(1).help(directory)
            }
            HStack {
                Button("选择目录…") {
                    let panel = NSOpenPanel()
                    panel.canChooseFiles = false
                    panel.canChooseDirectories = true
                    if panel.runModal() == .OK, let url = panel.url { directory = url.path }
                }
                if ["missing", "stale"].contains(registration) {
                    Button("注册 \(backend.title)") { register() }
                        .buttonStyle(.borderedProminent).disabled(!backend.supportsLocalPlayback)
                }
            }
        }
        .disabled(registering)
        .padding(20).glassEffect(.regular, in: .rect(cornerRadius: 16))
        Text("在 Edge 的扩展管理页重新加载 Framegen，刷新视频页，在 Picture → Interpolation method 中选择 \(backend.title)，然后开启 FG。")
            .foregroundStyle(.secondary)
    }

    private var statusText: String {
        switch registration {
        case "ready": return "已注册"
        case "missing": return "待注册"
        case "stale": return "主机已移动，需要重新注册"
        case "conflict": return "已绑定其他扩展，请核对目录或扩展 ID"
        case "": return "正在检查…"
        default: return registration
        }
    }

    private func register() {
        registering = true
        Task {
            defer { registering = false }
            do {
                _ = try await Client.registration(backend, directory: URL(fileURLWithPath: directory), check: false)
                refresh += 1
            } catch { registration = error.localizedDescription }
        }
    }
}
