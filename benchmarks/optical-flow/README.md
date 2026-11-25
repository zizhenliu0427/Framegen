# WebGPU video midpoint comparison

This experiment compares Framegen's video-only optical flow prototype against its bundled FlyHigh engine. Both run in the same unpacked Edge test extension and use the same GPU input textures. Flow builds a luminance pyramid with up to seven levels starting at half resolution. It estimates motion in both directions, scoring four neighboring coarse estimates before each finer search, following the approach described in [AMD FidelityFX Optical Flow](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/optical-flow/). At the finest level, each block checks its 3×3 neighborhood and refines the selected displacement to subpixel precision. When blending the warped frames, the video path estimates confidence from reprojected color and forward/backward motion agreement. AMD's [frame interpolation pipeline](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/frame-interpolation/) also uses game motion, depth-based disocclusion and inpainting. FlyHigh runs the 480p internal rung with 1080p output, bicubic rendering, repair level 2 and static protection. The benchmark generates one midpoint per pair.

## Reproduce on Windows

Pass `--old` to `node benchmarks/optical-flow/run.mjs` to benchmark the previous Flow version from the player's **Old** setting. Its scores go to `results-old`. Both versions check endpoints and seek behavior. The intermediate-phase RMSE target applies to **New**.

Install Edge, Node.js and FFmpeg. Run the following PowerShell commands from the repository root. The source footage is from Mercat, Viitanen and Vanne, [UVG dataset: 50/120fps 4K sequences for video codec analysis and development](https://ultravideo.fi/dataset.html), MMSys 2020. The dataset is CC BY-NC and the footage and generated crops stay under the ignored `.bench` directory.

```powershell
$dataDir = '.bench/flow-compare'
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
foreach ($scene in 'Beauty','Bosphorus','Jockey') {
  $clip = "$dataDir/$scene.hevc"
  if (!(Test-Path -LiteralPath $clip)) {
    curl.exe --fail --location --output $clip "https://ultravideo.fi/video/${scene}_3840x2160_120fps_420_8bit_HEVC_RAW.hevc"
    if ($LASTEXITCODE) { throw "Download failed for $scene" }
  }
  ffmpeg -v error -i $clip -vf "select='gte(n,12)*(eq(mod(n-12,48),0)+eq(mod(n-12,48),2)+eq(mod(n-12,48),4))',scale=1920:1080:flags=lanczos" -fps_mode passthrough -frames:v 36 -start_number 0 -y "$dataDir/$scene-%02d.png"
  if ($LASTEXITCODE) { throw "Extraction failed for $scene" }
}
node benchmarks/optical-flow/run.mjs
```

Each of the 36 triplets contains original 120 fps frames numbered `n`, `n+2`, `n+4`. The first and last frames act as 30 fps input. The withheld middle frame is the 60 fps target. The runner saves full-frame and motion-region RGB PSNR, timing and one comparison crop per scene to `.bench/flow-compare/results`. The motion mask selects pixels whose summed absolute endpoint RGB difference exceeds 48 on an 8-bit scale. The crops illustrate individual frames; scores use all selected pixels.

`queueMs` measures elapsed host time through GPU queue completion for a pre-uploaded pair, including JS dispatch. Image transfer back to the CPU, decoding, presentation and scoring are outside this measurement. Raw GPU query durations in `ms` can be null or quantized by the browser. Results measure independent pairs rather than sustained browser playback.

## Compare with AMD FSR 3.1

The shipping extension runs WGSL on the browser GPU. The development reference runs AMD's signed DX12 library from FidelityFX SDK `v1.1.4`, commit `c6efa6bf7f2027b3ec94f28578bb5965eabb9e55`. The library reports frame-interpolation provider `1.1.3`. The distinct SDK, FSR and provider version numbers identify different components. The DLL's SHA-256 is `12a5081257ec95b0b53ad51b4a87fb3c03f97fe0bbb59f9496968f8d50ef93a6`.

The reference feeds consecutive SDR frames to the official prepare and generate dispatches. It supplies current-to-previous pixel vectors from OpenCV DIS Medium and a constant 0.9 depth plane on ordinary video. A moving-rectangle check supplies exact foreground depth and motion and verifies the reset frame and seven midpoint positions. This measures the official SDK with reproducible video guidance. A game can supply its own per-object motion and depth, and Veyra can use a different motion provider.

From an x64 Visual Studio developer PowerShell, using the three UVG fixtures prepared above:

```powershell
$ref = '.bench/fsr31-reference'
$sdk = "$ref/sdk-source"
git clone --depth 1 --branch v1.1.4 https://github.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK.git $sdk
$dll = "$sdk/PrebuiltSignedDLL/amd_fidelityfx_dx12.dll"
cl /nologo /EHsc /std:c++17 /O2 "/I$sdk/ffx-api/include" benchmarks/optical-flow/reference-dx12.cpp "/Fo$ref/reference.obj" "/Fe$ref/reference.exe" /link d3d12.lib dxgi.lib
python -m pip install --target "$ref/python" opencv-python-headless==4.12.0.88 numpy==2.2.6
$env:PYTHONPATH = (Resolve-Path "$ref/python").Path
python benchmarks/optical-flow/reference-video.py --exe "$ref/reference.exe" --dll $dll --fixtures .bench/flow-compare --output "$ref/official"
node benchmarks/optical-flow/run.mjs
```

For continuous motion tests, place `ReadySetGo.hevc`, `ShakeNDry.hevc`, `HoneyBee.hevc` and `YachtRide.hevc` in `$ref/holdout`, using the same UVG download pattern. Use the 60 fps *Big Buck Bunny* release by the Blender Foundation / Sunflower project for the animation cases. The sources and reference images stay in the ignored benchmark directory. [UVG dataset](https://ultravideo.fi/dataset.html) · [Big Buck Bunny downloads](https://download.blender.org/demo/movies/BBB/)

```powershell
python benchmarks/optical-flow/reference-video.py --exe "$ref/reference.exe" --dll $dll --fixtures "$ref/holdout" --output "$ref/sequence" --sequence --scenes ReadySetGo ShakeNDry HoneyBee YachtRide
node benchmarks/optical-flow/run.mjs "$ref/sequence" --sequence
$suites = @('sequence')
foreach ($second in 66,146,304,463,225,425) {
  $suite = "animation-$second"
  python benchmarks/optical-flow/reference-video.py --exe "$ref/reference.exe" --dll $dll --fixtures "$ref/holdout" --output "$ref/$suite" --sequence --scenes "Bunny-$second" --source-file "$ref/holdout/bbb_sunflower_1080p_60fps_normal.mp4" --source-fps 60 --start ($second * 60)
  node benchmarks/optical-flow/run.mjs "$ref/$suite" --sequence
  $suites += $suite
}
node benchmarks/optical-flow/report-reference.mjs $ref .bench/flow-compare/results/scores.json @suites
```

Both paths receive the same two decoded input pictures. The withheld real midpoint is the quality target. The native path keeps its source history. The browser carries its motion history across consecutive pairs and also tests quarter phases, endpoints, odd dimensions and a seek. PSNR differences are browser minus native in dB. The temporal metric is the mean absolute change in RGB reconstruction error between neighboring midpoint frames, evaluated over the current motion mask in 8-bit channel units. The sequence results include a three-column crop from the frame with the largest motion-quality deficit in each clip, with the real frame on the left, browser output in the center and native output on the right.

### Measured on Edge with NVIDIA Blackwell, November 26, 2026

The tested output was 1920×1080 SDR at 2×. Seven UVG sequences and six animation excerpts provided 276 withheld midpoints. Of the 251 midpoints with motion-mask pixels, 247 scored within 1 dB of the native motion-region PSNR or better. The seven live-action sequences together averaged 0.15 dB below native. The largest individual deficit was 4.54 dB during a fast hand movement. A fade from black favored direct blending and substantially inflated the overall mean PSNR difference.

| Measurement | WebGPU Flow | Native FSR reference |
| --- | ---: | ---: |
| Temporal error, 206 adjacent pairs with motion | 8.68 | 8.70 |
| Motion PSNR difference, mean over the ReadySetGo sequence | −0.31 dB | baseline |
| Motion PSNR difference, mean over the YachtRide sequence | −0.48 dB | baseline |
| Motion PSNR difference, mean over the Jockey triplets | +0.01 dB | baseline |

The browser microbenchmark measured 3.9 ms median and 9.3 ms p95 through GPU queue completion. In a separate ten-second Edge player run at 1080p, the presenter displayed 294 source frames and 289 generated frames (58.3 fps), and the pacer recorded one drop. Display timing and visual quality on other GPUs, HDR inputs and higher output resolutions require their own measurements.
