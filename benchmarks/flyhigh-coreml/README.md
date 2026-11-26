# FlyHigh Ultra 在 Apple Neural Engine 上的实测

2026 年 11 月 26 日，在 M4 Pro 上，用扩展自带的 FlyHighFG 权重完成一次运动预测，再用 Metal 生成 3 张 3840×2160 的双三次采样插帧。Ultra 的工作尺寸为 1920×1088，预测输入为两张 480×272 的 BGR 张量。模型取 K=1、零初始状态，三个相位共用 t=0.5 的预测结果。

## 实测结果

同一对公园画面，每种配置预热 8 次，再串行测 180 次。除 P95 外，表中均为中位毫秒数。总耗时从两张已驻留的 RGBA 纹理开始，到 GPU 写完三张独立输出纹理结束，含同步和框架开销。

| Core ML 允许的设备 | 采样坐标 | 输入缩放 GPU | 预测耗时 | 三张 4K 合成 GPU | 每对总耗时 | 每对 P95 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| CPU＋GPU | FP16 | 1.92 | 6.00 | 4.97 | 13.30 | 14.29 |
| CPU＋Neural Engine | FP16 | 1.93 | 14.16 | 5.01 | 21.58 | 22.57 |
| CPU＋Neural Engine | FP32 | 1.90 | 19.06 | 5.05 | 26.74 | 27.91 |

FP16 坐标下，Core ML 的计算计划把 180 个非常量算子的首选设备都列为 Neural Engine，包括六个动态双线性采样。FP32 坐标下有 15 个算子首选 CPU。这个计数描述编译计划，耗时由独立的墙钟和 Metal 命令缓冲区时间戳测得。

公园、行人、树林各选一对 1080p 实拍帧，预先放大到 4K。FP16 的 NPU 配置共运行 540 次，每对耗时中位数 21.73 ms，P95 为 22.83 ms，最慢 23.71 ms。30 fps 片源每对有 33.33 ms，120 Hz 显示每帧间隔 8.33 ms。实验一次提交三张输出，衡量每对的处理量。实际呈现节奏、视频解码、跨进程传帧、网页合成和功耗仍需在播放器中测量。测试时关闭了运动修复和静态区域保护。

三组素材的 9 张输出逐通道对照官方 `getflyhigh/flyhigh-engine` v0.5.1 Metal 引擎。FP16 坐标的 PSNR 为 51.04–59.18 dB，各张平均绝对误差为 0.074–0.247 个 8 位色阶。公园一组使用 FP32 坐标时，三个相位为 58.40–59.78 dB。另用真实公园中间帧核对 1080p 双线性结果，FP16 NPU 为 21.0454 dB，官方引擎为 21.0456 dB。模型之间的一致性和相对真实视频帧的误差分别记录在[测量数据](m4-pro-results.json)中。

## 复现

使用 Apple Silicon、Xcode、FFmpeg，以及安装了 `coremltools==9.0` 和 NumPy 的 Python 3.12。下例从仓库根目录运行。`A` 和 `B` 为两端的 PNG，`TRUTH` 为可选的真实中间帧，`RELEASE` 为解压后的官方 macOS arm64 v0.5.1 发行目录。

```sh
bench=benchmarks/flyhigh-coreml
work=$(mktemp -d)
python "$bench/benchmark.py" --work "$work/model" --coordinates fp16 --first "$A" --last "$B" --runs 64
python "$bench/metal_reference.py" --work "$work/model" --release "$RELEASE" --first "$A" --last "$B" --truth "$TRUTH"

ffmpeg -v error -i "$A" -vf scale=3840:2160 -frames:v 1 -pix_fmt rgba -f rawvideo "$work/a.rgba"
ffmpeg -v error -i "$B" -vf scale=3840:2160 -frames:v 1 -pix_fmt rgba -f rawvideo "$work/b.rgba"
xcrun swiftc -swift-version 5 -O "$bench/ultra.swift" -o "$work/ultra"
for units in ne gpu; do
  "$work/ultra" "$work/model/maps-1920x1088.mlpackage" "$bench/ultra.metal" \
    "$work/a.rgba" "$work/b.rgba" "$work/render" "$units" bicubic 180
done
python "$bench/compare_ultra.py" --work "$work/render" --release "$RELEASE" \
  --first "$work/a.rgba" --last "$work/b.rgba" --sampler bicubic
```

`benchmark.py` 也可使用仓库的默认示例图。测 FP32 坐标时换用单独的工作目录，保留两组原始样本。4K 基准为上述尺寸专用，通过共享 Metal 缓冲区把输入和预测结果交给 Core ML，并在每轮检查输出是否写进指定缓冲区。输出到磁盘与逐像素验证均在计时后完成。
