# macOS 视频补帧实验

产品版 MetalFX 通过 Edge 扩展和 mpv/VapourSynth 调用同一套本机插帧实现。这里保留了接入播放器之前的独立实验和与 WebGPU Flow (new) 的对照结果。当前 Edge 和 mpv 均可直接选择 VideoToolbox。[产品安装与使用](../../native/metalfx/README.md) · [跨机交接](../../docs/handoff-2026-11-26.md)

## 2026-11-26 的结果

| 记录 | 测量内容 |
|---|---|
| [4K 四路慢放](records/2026-11-26/media/edge-4x-slow-motion.mp4) · [逐帧结果](records/2026-11-26/edge-4x-slow-motion.json) | M4 Pro。左上为真实 120 fps 中间帧，右上 Flow New，左下 MetalFX，右下 VideoToolbox + TurboJPEG。各 720p 工作尺寸，编码前在 4K 下评分。两段共 54 张插帧、20 张原帧，裁切后以 15 fps 播放。 |
| [原网页吞吐与短样本画质](records/2026-11-26/edge-videotoolbox-4x.json) · [局部对照](records/2026-11-26/media/edge-videotoolbox-4x.png) | 九轮真实扩展路径测量，5.5 秒预热后采样 10 秒。记录 4K 画布开关、工作尺寸、编解码时间、返回帧对数和实际画出的各相位。此轮画质用 18 张中间帧。 |
| [原生 VideoToolbox](records/2026-11-26/videotoolbox-4x.json) | 720p 和 1080p NV12，直接从同一对原帧请求三个相位。记录原生调用耗时和与 54 张 4K 真值的运动区亮度误差。 |
| [Edge 和 mpv 首轮基线](records/2026-11-26/results.json) · [4K 局部对照](records/2026-11-26/media/4k30-to-120.png) | Edge 使用 RGB，mpv 使用 Y。保留各场景、工作尺寸以及重复帧、混合帧基线。 |

归档时重新编译并复跑了三个入口。54 张中间帧的逐场景和合计指标均复现至表中三位小数；MetalFX 有 3 张的未舍入误差和略有差异。原生亮度评分复现为 720p 29.67 dB、1080p 30.00 dB，当轮 API 中位耗时分别为 10.39 和 32.20 ms。原网页横移片段复测返回 29.90 对/秒，10 秒中实际呈现了 299 张中间帧。

## 在 Apple Silicon 上复现

使用支持低延迟插帧的设备，实测环境为 M4 Pro、macOS 27.2.1、Xcode macOS 27 SDK、Microsoft Edge、Homebrew 的 FFmpeg 与 jpeg-turbo。原生亮度评分使用带 NumPy 的 Python。以下命令从仓库根目录执行。构建只写入 `output/`，播放器测试为本次运行创建临时 Edge 配置。

```sh
native/metalfx/build.sh
benchmarks/metalfx/videotoolbox/build.sh
bench=benchmarks/metalfx/videotoolbox
out=output/metalfx-research
```

**原网页吞吐。** 准备至少 20 秒的 4K30 SDR MP4。`metal`、`imageio` 和 `turbo` 分别调用产品 MetalFX、VideoToolbox + ImageIO、VideoToolbox + TurboJPEG。最后两个参数控制工作高度和最大输出分辨率（`4k` 为 2160p，否则 1080p）。记录中的 headless Edge 实际回调约 60 Hz，物理 120 Hz 屏幕需在前台另测。

```sh
node "$bench/playback.mjs" /path/to/4k30.mp4 turbo "$out/playback.json" 720 4k
```

**macOS HDR 播放。** 从仓库根目录运行 `native/metalfx/build.sh --with-vapoursynth --with-videotoolbox` 和 `python3 benchmarks/metalfx/videotoolbox/check-hdr.py --edge`。脚本生成 10 位 PQ 和 HLG 运动片，通过 mpv 核对完整输出的源帧哈希、时长、相位和高光，再通过 Edge 扩展检查原网页输出轨、实际送到轨道的合成帧和插帧高光。指定自己的 PQ 片时可运行 `FRAMEGEN_BENCH_HDR=pq node benchmarks/metalfx/videotoolbox/playback.mjs clip.mp4 videoToolbox report.json 480 4k fixed`。

**画质和慢放。** 从 UVG 下载 Jockey、ReadySetGo 的 3840×2160 8-bit HEVC 版本，命名为 `Jockey.hevc`、`ReadySetGo.hevc`，并把 `clips` 指向下载目录。两个测试使用从零起算的第 20 到 56 张原帧。浏览器用逐帧图片驱动扩展的 Flow 和 NativeStream，测试服务器经本机管道传递同样的 JPEG 消息；上面的播放测试覆盖实际 Native Messaging 和播放器调度。亮度评分脚本从 HEVC 解码，使用 NV12 原生接口，给出另一组独立结果。

```sh
clips=/path/to/uvg
mkdir -p "$out/frames"
for scene in Jockey ReadySetGo; do
  ffmpeg -v error -i "$clips/$scene.hevc" -vf 'select=gte(n\,20)' -frames:v 37 \
    -fps_mode passthrough -start_number 0 "$out/frames/$scene-%02d.png"
done
python3 "$bench/quality.py" "$out/frames" "$out/comparison"
ffmpeg -v error -framerate 15 -i "$out/comparison/Jockey-%02d.png" \
  -framerate 15 -i "$out/comparison/ReadySetGo-%02d.png" \
  -filter_complex '[0:v][1:v]concat=n=2:v=1:a=0,format=yuv420p[v]' -map '[v]' \
  -c:v libx264 -crf 14 "$out/comparison/slow-motion.mp4"
python3 "$bench/nv12-score.py" "$clips" "$out/nv12.json"
```

## 素材与许可

此目录收录的两张 PNG 和四路慢放来自 Tampere University 的 Ultra Video Group，取自 Jockey 与 ReadySetGo，供非商业技术研究。依据来源许可 CC BY-NC 3.0 Unported 分发。处理包括抽帧、生成中间帧、裁切、缩放、排版标注及慢速编码。原作署名为 A. Mercat, M. Viitanen, J. Vanne, *UVG dataset: 50/120fps 4K sequences for video codec analysis and development*, ACM MMSys, 2020。[素材与出处](https://ultravideo.fi/dataset.html) · [许可条款](https://creativecommons.org/licenses/by-nc/3.0/)

首轮基线还包含 Xiph 收录的 1080p 片段。仓库保存逐场景指标。含 SVT 片段的裁切图 `edge-crops.png` 保留在本机实验输出；素材来源对使用目的及随附文件有单独要求。[素材索引](https://media.xiph.org/video/derf/) · [SVT 测试集说明](https://media.xiph.org/video/derf/vqeg.its.bldrdoc.gov/HDTV/SVT_MultiFormat/SVT_MultiFormat_v10.pdf)
