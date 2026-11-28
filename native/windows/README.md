# Windows 本机补帧客户端

这一版提供桌面启动器、mpv / VapourSynth 滤镜，以及 Edge 原网页内的补帧。原帧来自播放器解码或网页视频元素。Edge 保留原网页的音频、字幕、进度条和弹幕；用户选择 Windows 算法时才启动本机进程。

| 菜单 | 浏览器与滤镜共用的后端 | 已接入倍率 |
|---|---|---|
| DLSS-G | `vs-framegen` v0.2.2 的 `vdlssg` 和随包 `dlss45` 第三方兼容运行时 | 2×、4× |
| NVIDIA VFG | Edge 走 [nvvfx.py](nvvfx.py)：用同一安装包随附的 NVIDIA Video Effects 运行时，NVDEC、CUDA、NVENC 全程在显存，最大 4K。mpv、JPEG 回退和自检不通过时用同版本 `vvfg` | 2×、4×；宿主支持 8×，网页受 pacer 限制 |
| FSR 3.1 | FidelityFX SDK v1.1.4 的 AMD 签名 DX12 DLL。OpenCV DIS 从视频估计当前帧到上一帧的运动，深度取常量 | 2× |

## 安装与使用

源码安装需要 Windows x64、.NET 10 SDK、支持 C++ 的 Visual Studio Build Tools、CMake、能运行 pip 的 Python，以及可导入 VapourSynth 4 的 64 位 Python。已验证 SVP 4 附带的 mpv、Python 3.12 和 VS R70。桌面播放需要编译时启用了 VapourSynth 的 mpv。本次验证硬件为 RTX 5090。

```powershell
.\native\windows\install.ps1 -VapourSynthPython 'C:\Program Files\SVP 4\mpv64\python.exe'
```

安装器下载固定版本的滤镜包并核对 SHA-256，从固定提交下载 FSR 头文件和签名运行库，编译 DX12 工作进程与两个 Windows 启动器。依赖存放在 `output/windows`，Edge 主机注册在当前用户的注册表中。已有本地依赖时可传 `-PluginDir` 和 `-FsrSdk`。项目 Git 只保存接入代码；分发安装包时还需逐项核对上游运行库许可。[vs-framegen 发布包](https://github.com/o5-null/vs-framegen/releases/tag/v0.2.2) · [第三方运行库说明](https://github.com/o5-null/vs-framegen/blob/v0.2.2/THIRD_PARTY_NOTICES.md) · [AMD SDK](https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/tree/v1.1.4)

- **桌面**。运行 `output/windows/Framegen.exe`。WinUI 3 的「本地视频」页可选算法和倍率，再用文件选择器打开视频。「浏览器扩展」页显示本机 Edge 主机的注册状态。GUI 和命令行使用同一个 mpv 启动脚本。其他 VapourSynth 宿主可通过 `providers.interpolate(clip, method, factor, plugin_folder)` 获取视频节点。
- **桌面自适应**。默认选「自动」，根据片源帧率、播放速度和显示刷新率选择原帧、2× 或 4×。持续掉帧或播放进度落后时先降低插帧工作尺寸，再降低倍率。播放稳定后逐步恢复。Auto 初始短边上限为 1080，原帧保留源分辨率。固定倍率使用源分辨率。FSR 的上限为 2×。
- **Edge**：加载本仓库 `extension/`，重载扩展并刷新视频页。在 **Picture → Interpolation method** 选择 Windows 项。注册默认根据本地解压目录计算扩展 ID；如果 Edge 的实际 ID 不同，向安装脚本传 `-ExtensionId`。移动仓库后需要重新注册。
- **浏览器画质**。NVIDIA VFG 的 GPU 宿主支持最长边 3840、最短边上限 2160 的工作尺寸，可选「极致 · 1440p」和「4K · 2160p」。4K30 片源在 4K 工作尺寸、固定 4× 下满速，见[交接记录](../../docs/handoff-2026-11-27.md)「VFG 的 GPU 宿主」一节。其他 Windows 方法支持最长边 1920、最短边上限 1080 的工作尺寸。Ultra 可用到 1080p，High 上限为 720p。1080p 的 JPEG 回复按相位分块发送，单条消息低于 1 MiB。WebGL 2 可用时，从前后原帧恢复稳定区域的颜色和纹理。网页 Auto 会按显示上限、迟到和排队情况调节倍率及工作尺寸。1080p 固定 4× 更依赖本机传输速度。实测范围为可读取的 SDR 视频。

```powershell
.\native\windows\play-mpv.ps1 'D:\Videos\clip.mkv'
.\native\windows\play-mpv.ps1 'D:\Videos\clip.mkv' -Provider winVFG -Factor 4
.\native\windows\play-mpv.ps1 'D:\Videos\clip.mkv' -Provider winFSR -Factor 2
```

## 研究与实现选择

- Veyra 把 NGX、NVIDIA 视频特效和 FidelityFX 各自接在本机呈现管线里。这里借鉴了连续帧输入、历史重置和后端分离。Framegen 的网页走 `VideoFrame` 输入，同一页面的 canvas 回显。[Veyra DLSS](https://github.com/Likely7/Veyra-NRVideo/blob/main/src/ngx/DlssFgBackend.cpp) · [VFG](https://github.com/Likely7/Veyra-NRVideo/blob/main/src/pipeline/VfgBackend.cpp) · [FSR](https://github.com/Likely7/Veyra-NRVideo/blob/main/src/gfx/FsrFgPresenter.cpp)
- MPC-NeuralRenderer 演示了视频渲染器内部的生成与呈现调度。`vs-framegen` 可交回指定时间点的帧，更适合让 mpv 和 Edge 共享。Windows 的 NVIDIA 接入使用其公开滤镜 ABI；DLSS 结果特指上述兼容运行时。FSR 4 第三方滤镜在本机探索性平移测试中多次给出接近端点的画面，正式菜单使用已通过中点验证的 FSR 3.1。[MPC-NeuralRenderer](https://github.com/ivderezin/MPC-NeuralRenderer/tree/main/Source/FrameGeneration) · [VapourSynth 后端](https://github.com/o5-null/vs-framegen)
- Edge 复用本项目 Mac 已有的 Native Messaging 调度。输入帧、返回相位和 seek 后的请求有独立标识。厂商滤镜标记切镜或保持原帧时，浏览器跳过相应相位。FSR 保持一个 DX12 上下文，跳转时重新播入历史首帧。管道采用当前用户本机的标准输入输出。[浏览器接口](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)

## 实测与复现

RTX 5090，驱动 621.24，Windows Edge 158。以 1080p30 的 Bosphorus 视频在原网页播放，工作尺寸 1280×720，各预热 5.5 秒后统计 45 秒。表中只计采样期间显示的**中间帧**。浏览器实际回调约 102–106 Hz，原帧呈现计数也可能包含重复显示。桌面导出的时间轴与浏览器实时吞吐分别测量。

| 后端 | Edge 实际中间帧 | ¼ / ½ / ¾ 各自呈现数 | mpv 720p30 无损导出 | 720p 运动区域 PSNR |
|---|---:|---|---|---:|
| DLSS-G 4× | 2807 / 45 s | 943 / 928 / 936 | 120 fps | 26.48 dB |
| NVIDIA VFG 4× | 2330 / 45 s | 712 / 795 / 823 | 120 fps | 27.60 dB |
| FSR 3.1 2× | 1089 / 45 s | 0 / 1089 / 0 | 60 fps | 27.06 dB |

11 月 26 日的 mpv 测试每档验证了 32 张导出帧。所有保留的原帧 YUV 哈希逐张匹配源视频，每张中间帧都与两端不同，最大时间戳偏差约 0.334 ms。11 月 27 日另做了与 FlyHigh Ultra 的同源、同尺寸、同相位比较，记录了动画与实拍各自的输赢、时间稳定性及实际回显吞吐。[同条件对照与复现](../../docs/handoff-2026-11-27.md)

```powershell
& 'C:\Program Files\SVP 4\mpv64\python.exe' native/windows/smoke.py
& 'C:\Program Files\SVP 4\mpv64\python.exe' native/windows/quality.py .bench/flow-compare/quality-1920
$env:FRAMEGEN_BENCH_SECONDS = '45'
node benchmarks/metalfx/videotoolbox/playback.mjs .bench/flow-compare/long-1080.mp4 winVFG output/windows/vfg.json 720 hd
```

`quality.py` 的输入文件名是 `Beauty-00.png` 至 `Beauty-19.png`，另外两组为 `Bosphorus` 和 `Jockey`。从各 120 fps 源片的第 12、156、300、444 帧起，各取连续五张，输入第 1、5 张，对照第 3 张。采样结果见 [Windows 测量记录](../../benchmarks/windows/records/2026-11-26/)。
