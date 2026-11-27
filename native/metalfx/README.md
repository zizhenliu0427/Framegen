# Framegen 视频补帧客户端（macOS）

MetalFX 的 Edge 主机和 VapourSynth 滤镜共用 `FramePair.mm`。输入是相邻的两张已解码 SDR 彩色帧。Metal 着色器从当前帧向前一帧做分块运动估计，向 MetalFX 提供像素位移和常量深度。2× 模式生成一个时间中点。4× 模式先生成中点，再用第二个 MetalFX 实例分别处理前后半段，得到 ¼、½、¾ 三个相位。两次半段插值复用同一组运动矢量，按半段时长缩放位移。遮挡区域的质量受运动估计和常量深度限制。

## 图形客户端与 VideoToolbox

运行下列命令构建并打开本机的 SwiftUI 客户端。桌面应用会随包携带两个 Edge 主机、两个 VapourSynth 滤镜和 mpv 脚本。编译使用 Xcode 26 或更高版本、Homebrew 的 FFmpeg、jpeg-turbo、zimg 和 VapourSynth，播放还需要支持 VapourSynth 的 mpv。在另一台 Mac 上请使用该机的依赖重新构建。

```sh
native/metalfx/desktop/build.sh
open output/metalfx/Framegen.app
```

**本地视频**页可以选择 VideoToolbox 或 MetalFX，指定自动、2× 或 4× 以及插帧工作尺寸，再用文件选择器打开视频。VideoToolbox 的本地路径支持逐行 8 位 SDR、10 位以上 BT.2020 PQ（HDR10）和 HLG。帧率自适应、字幕和音频使用现有 mpv 路径。支持 VideoToolbox 的 Mac 首次使用时默认选中它。

**浏览器扩展**页选择 Edge 已加载的 `extension/` 目录及所需后端，可检查或注册对应本机主机。Edge 和 mpv 的设置独立。重新加载扩展并刷新网页后，在 Picture → Interpolation method 中选择 **VideoToolbox (Mac · 2×/4× preview)** 或 **MetalFX (Mac · 2×/4× preview)**。移动 App 后，可在这里重新注册已失效的主机路径。

VideoToolbox 的 SDR 路径使用低延迟插帧接口和 8 位 NV12。Edge 和 mpv 的 HDR 路径使用 `VTFrameRateConversionConfiguration`，在线性 BT.2020 半精度浮点 RGB 上插帧，再按片源的 PQ 或 HLG 传递函数写回。已解码的原帧直接交给播放器。mpv 检测到 Dolby Vision 或 HDR10+ 动态元数据时切回原片。[画质、开销与慢放](../../benchmarks/metalfx/README.md)

**在 Edge 测 HDR。** 重新加载扩展并刷新视频页，播放可读取的 BT.2020 PQ 或 HLG 视频。在 Picture 中选择 **VideoToolbox (Mac · 2×/4× preview)**，把 **HDR video** 选为 **Real HDR (experimental)**，再开启 FG。默认 **Show original** 会继续播放原片。HDR 模式用 VP9 Profile 2 传入缩小的 10 位参考帧，用无损压缩传回 10 位插帧。扩展通过网页视频轨显示原帧和插帧，显示器和浏览器负责最终映射。网页模式保留基础 PQ/HLG 色彩信息，需要逐帧动态元数据的片源可用 **Show original**。480p 工作尺寸是本机验证过的 720p30 → 60 设置。

```sh
native/metalfx/build.sh --with-videotoolbox --with-vapoursynth
python3 native/metalfx/register-edge.py --backend videotoolbox
native/metalfx/play-mpv.sh --videotoolbox --auto --720p /path/to/video.mp4
```

## 编译和使用

需要 macOS 26 或更高版本、含 MetalFX Frame Interpolation 的 macOS SDK，以及通过 `supportsDevice` 检查的 Metal GPU。从仓库根目录运行下列命令。只使用 Edge 时可以省略 `--with-vapoursynth`。桌面滤镜还需要 VapourSynth 4 的开发头文件以及启用了 VapourSynth 的 mpv。

```sh
native/metalfx/build.sh --with-vapoursynth
python3 native/metalfx/register-edge.py
native/metalfx/play-mpv.sh /path/to/video.mp4
native/metalfx/play-mpv.sh --4x --1080p /path/to/video.mp4
```

**Edge** 使用此仓库的 `extension/`。注册脚本默认允许这个解压目录的扩展 ID，如使用不同 ID，可传 `--extension-id`。重新加载扩展，刷新视频页，在 **Picture → Interpolation method** 选择 **MetalFX (Mac · 2×/4× preview)**，将输出倍率设为 **Auto**，然后开启 FG。Auto 按实测片源帧率、浏览器刷新回调和可选的 FPS 上限选择 1×、2× 或 4×。关闭显示限制时，Auto 仍遵守手设的 FPS 上限。中间帧持续迟到或本机处理排队时，先降低插帧工作分辨率，再降低倍率。负载稳定后逐档恢复。也可手选 2× 或 4×。4× 模式的画面调度延迟下限为 100 ms，2× 为默认的 60 ms。注册清单指向 `output/metalfx/framegen-metalfx`，移动仓库后需更新清单。

**画质设置**控制送入本机的分辨率。2× 模式的 288p 和 360p 档使用无损像素传输，更高分辨率和 4× 模式使用 JPEG，最高 720p。原帧保留在浏览器，以播放器的实际画布尺寸呈现。`4K canvas` 控制这块画布的上限。网页继续负责音频、字幕和交互，逾期的插帧由播放器使用原帧补位。当前浏览器通道需要支持 `VideoFrame` 和 `Uint8Array.toBase64/fromBase64` 的 Edge，以及可读取的普通视频。

**mpv** 启动脚本默认使用 `--auto`，根据片源标称帧率、播放速度和显示刷新率选倍率。读取不到显示刷新率时按 60 Hz 处理。VideoToolbox 的工作尺寸可选 `--720p`、`--1080p`，以 1920×1080 横屏或等效竖屏大小为上限，原片可为 4K。PQ/HLG 使用 mpv 默认显示设置时会请求对应的 BT.2100 显示层。持续掉帧或播放进度落后时，Auto 先降低工作尺寸，再降倍率。回到 1× 时移除插帧滤镜，播放稳定后再试高档。手动 `--2x` 或 `--4x` 固定倍率，音频和字幕由 mpv 处理。其他 VapourSynth 4 宿主可通过 `core.framegenvt.Midpoint` 或 `core.framegenvt.Interpolate4x` 传入标记为线性 BT.2020 的 RGBH 帧。

HDR 回归使用 `python3 benchmarks/metalfx/videotoolbox/check-hdr.py`。它生成 PQ 和 HLG 的 10 位运动片，检查 2×/4× 输出的时间戳、片尾停留时长、原帧哈希、运动相位及高光和色度码值。附加 `--edge` 会启动隔离的 Edge 配置，加载当前扩展并检查输出视频轨和插帧的高光。默认 FFV1 导出只用来核对像素和时序。播放色彩标记另外从 mpv 输出日志和 Edge 视频轨读取。

## M4 Pro 验证

2026-11-26，macOS 27.2.1，独立 Edge 158 配置加载真实扩展。预热 5.5 秒后计数 10 秒，实际回调约 60 Hz。720p 2× 的前后对照均使用同一段横移视频，并在跳转到同一位置后测量。

| 片源与设置 | 实际呈现的中间帧 | 条件 |
|---|---:|---:|
| 720p30 → 2×，720p 工作尺寸 | 改前 124；改后 299、296 | 每轮理想值 300 |
| 720p15 → 4×，480p 工作尺寸 | 444 | ¼、½、¾ 各 148 张 |
| 4K30 → 强制 4×，480p 工作尺寸 | 539 | 关闭显示限制，另呈现 53 张原帧 |

同一 Edge 测试页使用 Auto、480p 工作尺寸和 60 Hz 回调，播放中改变速度。有效片源帧率依次为 15、30、60 fps，实际倍率依次为 4×、2×、1×，各档的两秒采样分别呈现 90、57、0 张插帧。另一次将 15 fps 片源的 Auto 上限设为 30 fps，实际选择了 2×。

mpv 使用 6 秒、180 张原帧的 3840×2160 横移视频。`--vo=null --untimed --no-audio` 测量从启动到处理结束的墙钟时间，包含解码、像素格式转换、插帧和缩放。物理屏幕输出和持续播放需要单独测量。

| 4K30 → 4× | 整段耗时 |
|---|---:|
| `--native` | 13.18 秒 |
| `--1080p` | 4.77 秒 |
| `--720p` | 3.70 秒 |

mpv 播放 4K30 时，通过 `--display-fps-override=120` 和 `--vo=null` 验证 Auto 的滤镜输出。正常播放使用 4×，两倍速降至 2×，恢复正常速度后回到 4×。另以 `--auto --native` 从短边 2160 像素起步，过载后自动降到 1080 像素并维持 4×。

用 `--4x --1080p` 无损导出前 121 张 4K 帧。`ffprobe` 检测到 `r_frame_rate=120/1`，第 0 张到第 120 张覆盖 1 秒，最大时间戳偏差低于 0.34 ms。31 张原帧的完整 YUV 像素哈希全部与输入一致。30 个间隔各有三张不同的插帧，均与相邻原帧不同。

`python3 native/metalfx/smoke.py` 使用 `ffmpeg` 和原生主机，以已知平移序列验证连续帧、跳转和 JPEG 往返。九张 4× 输出均比其他候选相位更接近各自的真值。Node 回归还覆盖重建工作尺寸、在途请求期间跳转以及显示刷新率限制。

## 参考实现

- Apple 说明了颜色帧、深度和运动纹理的接口及运行时设备检查。[MetalFX 接口](https://developer.apple.com/documentation/metalfx/mtlfxframeinterpolatordescriptor) · [WWDC 演示](https://developer.apple.com/videos/play/wwdc2025/211/)
- SuperResVideoPlayer 的 libmpv 播放器把 Vision 光流交给 MetalFX 生成中点。maclauncher 使用从图像估计的运动和常量深度，并独立调整运动估计尺寸。[SuperResVideoPlayer](https://github.com/ken8303/SuperResVideoPlayer) · [maclauncher](https://github.com/procrastinine/maclauncher/blob/master/docs/graphics/PROVIDERS.md)
- vs-framegen 把不同后端封装为 VapourSynth 滤镜。mpv 的 VapourSynth 桥接提供解码帧和帧时长，并在 seek 时重建脚本。[vs-framegen](https://github.com/o5-null/vs-framegen) · [mpv 手册](https://mpv.io/manual/stable/#video-filters-vapoursynth)
- Stellaria Motion 记录了原网页回显遇到的输入抖动与回传排队。Framegen 在相邻原帧到齐时送算，每个播放器最多同时处理两对原帧。本机按顺序更新运动历史，回传图像的解码可和下一对原帧的计算重叠。[Stellaria Motion](https://github.com/Stellaria-Studio/Stellaria-Motion#why-not-pure-browser-realtime) · [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)
