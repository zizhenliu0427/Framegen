# WebGPU video midpoint comparison

This experiment compares Framegen's video-only optical flow prototype against its bundled FlyHigh engine. Both run in the same unpacked Edge test extension and use the same GPU input textures. Flow builds a luminance pyramid with up to seven levels starting at half resolution. It estimates motion in both directions, scoring four neighboring coarse estimates before each finer search, following the approach described in [AMD FidelityFX Optical Flow](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/optical-flow/). At the finest level, each block checks its 3×3 neighborhood and refines the selected displacement to subpixel precision. When blending the warped frames, the video path estimates confidence from reprojected color and forward/backward motion agreement. AMD's [frame interpolation pipeline](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/frame-interpolation/) also uses game motion, depth-based disocclusion and inpainting. FlyHigh runs the 480p internal rung with 1080p output, bicubic rendering, repair level 2 and static protection. The benchmark generates one midpoint per pair.

## Reproduce on Windows

Pass `--old` to `node benchmarks/optical-flow/run.mjs` to benchmark the previous Flow version from the player's **Old** setting. Its scores go to `results-old`. Both versions check endpoints and seek behavior. The intermediate-phase RMSE target applies to **New**.

Install Edge, Node.js and FFmpeg. Run the following PowerShell commands from the repository root. The source footage is from Mercat, Viitanen and Vanne, [UVG dataset: 50/120fps 4K sequences for video codec analysis and development](https://ultravideo.fi/dataset.html), MMSys 2020. The dataset is CC BY-NC and the footage and generated crops stay under the ignored `.bench` directory.

The Windows iGPU record includes one cropped comparison derived from the UVG *Jockey* sequence. The crop is provided under [CC BY-NC 3.0](https://creativecommons.org/licenses/by-nc/3.0/). [Comparison image](records/2026-11-26/rdna2-4k-jockey-crop.png) · [Measurements](records/2026-11-26/rdna2-edge-webgl-vs-legacy.json)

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

## Compare Legacy WebGPU and WebGL 2 on Apple Silicon

The records below follow several earlier shader revisions. The `mac-legacy-flow-bench` branch at `64f087f` preserves the final prototype in this series. The current Edge extension on `main` exposes its integrated backend as **Flow (WebGL 2)**. Run the hardware comparison with Node and Chrome. The default renderer check selects Apple GPUs. `CHROME_PATH` selects a different Chrome binary. The runner uses a temporary browser profile and a loopback-only server.

```sh
node benchmarks/optical-flow/run-legacy-api-compare.mjs --motion-sequence /tmp/legacy-apis.json 321x181 1280x720 1920x1080 3840x2160
node benchmarks/optical-flow/run-legacy-api-compare.mjs --webgl-only /tmp/legacy-gl-only.json 1920x1080
```

The benchmark compares the shipping WebGPU `flowLegacy` kernels with a WebGL 2 fragment-shader port. Both use the same luminance pyramid, bidirectional search neighborhoods, subpixel refinement and confidence-weighted warping. They estimate motion once per pair. WebGL writes three quartile phases to separate RGBA8 textures in one draw. Its single-phase entry point also supports arbitrary interpolation times. The module and test player work independently of WebGPU. At the time of the initial measurements, WebGL playback used the standalone fixture.

For each working resolution, the runner compares output bytes on five shared RGBA input pairs. Three come from the bundled 720p clip, one from the bundled photo pair, and one from a known pan across a textured photo. The odd-size case exercises edge clamping. For each pair it checks five individual phases (including endpoints and thirds) and all three outputs from the combined draw. `--motion-sequence` adds 45 intermediate frames from animation, a panning foreground with thin occluders, a hard cut and a native-pixel textured pattern with two motion directions. Each sequence entry records peak channel error and the change in signed output error since the preceding intermediate frame. The first phase of each pair also records three interleaved timing samples from each backend after warm-up.

Kernel measurements run after upload and warm-up. Each API gets 40 samples per stage in alternating rounds. The full stage spans one estimate and three syntheses from JS submission through queue completion. The estimate-only and three-synthesis stages are independently synchronized samples. Wall-clock results include browser dispatch and fence handling.

The page playback fixture runs the bundled 24 fps video at 1.25× and asks Chrome's headless scheduler for 120 Hz. The same canvas capture, target sizes and scheduling logic drive both APIs. Four six-second measurements run in WebGPU, WebGL, WebGL, WebGPU order after individual warm-ups. The report counts unique source and intermediate draws submitted to a full-size canvas and includes actual callback rate and phase counts. Final scanout, power and sustained thermal behavior need separate measurements. The 1080p and 4K cases upscale the fixture to those actual processing dimensions.

### Initial M4 Pro port, 26 November 2026

macOS 27.2.1, 20-core Apple M4 Pro GPU, Chrome 150.0.7871.187. Each timing is milliseconds for one pair and all three intermediate frames. Each playback range spans two six-second trials.

| Working size | WebGPU p50 / p95 ms | WebGL 2 p50 / p95 ms | WebGPU canvas draws/s | WebGL 2 canvas draws/s |
|---|---:|---:|---:|---:|
| 1280×720 | 0.98 / 2.06 | 3.79 / 4.95 | 115.6–116.3 | 117.3–117.5 |
| 1920×1080 | 1.38 / 1.96 | 5.52 / 5.94 | 117.3–117.3 | 116.2–117.3 |
| 3840×2160 | 4.40 / 5.17 | 11.70 / 13.46 | 117.5–117.7 | 113.5–117.1 |

The 720p and 1080p generated samples matched byte for byte in RGB. At 4K the maximum difference was two levels on one 8-bit channel. At 4K, median motion estimation alone took 2.20 ms on WebGPU and 8.57 ms on WebGL 2. The two backends differ most in the motion search. The timing gap leaves WebGPU more headroom even where both backends approach the page target.

In an independent run the browser withheld WebGPU on a test hostname mapped to loopback. The WebGL 2 page drew 176 source frames and 524 generated frames in six seconds at 1080p. The capture-to-canvas validation sampled the displayed source image before timing.

[Raw measurements](records/2026-11-26/m4-pro-legacy-apis.json) · [WebGL-only playback](records/2026-11-26/m4-pro-webgl-only.json)

### Test a WebGL-only GPU

For a hardware playback check on an Intel GPU, run the following from the worktree. Change the renderer substring for other devices. The runner reports the actual renderer and rejects software rendering. Chrome uses its platform ANGLE backend on Windows and Linux. Only the Apple Metal backend has been tested in this worktree.

```sh
node benchmarks/optical-flow/run-legacy-api-compare.mjs --webgl-only --renderer=Intel webgl-only.json 1280x720 1920x1080
```

WebGL-only mode uses two reusable source textures, checks both a source frame and a generated midpoint against the displayed canvas, and records each generated phase, GPU-busy skips and the 95th percentile draw interval. The test withholds optional float color-buffer and float filtering extensions. The port carries the original float32 bit patterns through core `RGBA32UI` targets. `RG16I` holds the signed candidate displacements and a shared `RG32UI` scratch framebuffer holds each row winner and its full float32 score. Hardware still needs WebGL 2, the requested framebuffer dimensions, and enough memory for the working set. On a machine with both APIs, `--kernels-only --renderer=Intel` compares the kernels. The batch test submits eight complete pairs per fence. Each row includes JS submission time, elapsed time through completion per pair and an idle-fence measurement. These intervals include browser and driver scheduling.

### Optimized Legacy search on the M4 Pro

Forward and backward raw vectors occupy separate rows of one two-channel target. This lets separate fragments search both directions. A candidate drops out once its partial sum of absolute differences reaches the current best score. Exact zero-displacement matches and duplicate winners avoid redundant work. The port retains the original motion grid, pyramid, search radius, output dimensions and three interpolation phases.

Times below are median milliseconds for one estimate and three output frames. Each batch column shows milliseconds per pair over batches of eight, including the final wait. The full-pair measurements use a completion fence after each pair. Baseline and optimized results are separate runs on the same hardware.

| Size | Original GL pair | Optimized GL pair | WebGPU pair | Original GL batch | Optimized GL batch | WebGPU batch |
|---|---:|---:|---:|---:|---:|---:|
| 720p | 3.85 | 1.86 | 0.98 | 3.20 | 1.29 | 0.84 |
| 1080p | 5.30 | 2.58 | 1.38 | 4.94 | 2.23 | 1.29 |
| 2160p | 12.09 | 5.76 | 4.35 | 11.87 | 5.74 | 4.14 |

The five shared pairs include three mostly static video pairs, a textured frame pair and a known full-image pan. Pixel checks cover endpoints and all three intermediate phases. The optimized port matched WebGPU byte-for-byte at 720p and 1080p on these samples. The maximum 4K difference was one 8-bit RGB code value. Old integrated GPU performance still needs a hardware run.

[Original run with batch timings](records/2026-11-26/m4-pro-legacy-before-search-optimization.json) · [Optimized run with per-pair timings and pixel checks](records/2026-11-26/m4-pro-legacy-optimized.json)

### Packed search and combined synthesis on the M4 Pro

The WebGL port packs the even and odd luminance samples for each eight-pixel row into two four-channel texels. Above the finest level, larger motion grids evaluate the seven search rows separately and select the first candidate with the lowest score in the original scan order. The pyramid writes sums in horizontal-then-vertical order. The absolute values on nonnegative partial sums preserve rounding boundaries on the tested Metal compiler. Removing those boundaries changed a winning motion vector on a 4K occlusion sample. The regression fixture includes that exact pair.

The 4× draw shares the four neighboring motion vectors across its phase outputs. A zero interpolated field at the output pixel leaves all the reference warps at that same position, so that branch can reuse both input colors and their confidence. The single-phase path supports the player's other interpolation factors.

The following measurements use Chrome on the 20-core M4 Pro. Each table entry is elapsed milliseconds per input pair including one motion estimate and three intermediate frames. The previous and updated implementations ran the same fixtures. WebGPU and updated WebGL alternated within the final run. The batch test amortizes one completion wait over eight pairs. The motion-sequence column uses a separate wait for each pair and a more demanding set of inputs.

| Size | Previous WebGL median | Updated WebGL median | WebGPU median | Batch, WebGL / WebGPU | Motion sequence, WebGL / WebGPU |
|---|---:|---:|---:|---:|---:|
| 720p | 1.83 | 1.36 | 0.98 | 0.87 / 0.83 | 2.48 / 1.32 |
| 1080p | 2.52 | 1.71 | 1.36 | 1.38 / 1.25 | 3.16 / 1.98 |
| 2160p | 5.90 | 3.40 | 4.42 | 3.85 / 4.28 | 5.87 / 5.08 |

On the five standard pairs, WebGL / WebGPU p95 was 2.01 / 1.41 ms at 720p, 2.60 / 2.60 ms at 1080p and 6.26 / 5.43 ms at 2160p. Each tested size passed 40 checks on the five pairs and 45 intermediate frames from the motion sequences. All compared RGB channels matched at 321×181, 720p and 1080p. At 2160p the maximum channel difference was one level on the eight-bit scale. The motion set includes synthetic native-resolution detail. The playback fixture scales a 720p clip and measures draws submitted to the canvas. Older GPU throughput and sustained playback of native 4K footage require separate hardware measurements.

[Previous implementation on the same fixtures](records/2026-11-26/m4-pro-before-packed-flow.json) · [Final comparison and playback](records/2026-11-26/m4-pro-packed-flow.json) · [Standalone WebGL 2 playback](records/2026-11-26/m4-pro-packed-webgl-only.json)

### WebGL trajectory blending versus WebGPU Flow New

The experimental WebGL renderer keeps the Legacy motion search. For each pixel it follows the forward and backward motion separately and interpolates the two endpoint colors on each trajectory. The trajectory with the smaller squared RGB disagreement receives more weight. Both endpoint colors were already fetched by the old blend for its confidence check. The new blend drops two motion-field lookups per moving pixel per phase and uses the same output textures and draw calls. Single-phase and combined 4× rendering use the same shader function. The default standalone WebGL path uses this blend. The Legacy API parity benchmark selects the original blend explicitly.

Five native 1920×1080 Xiph clips supplied frames 0 through 12. Each method received frames 0, 4, 8 and 12 in order and predicted the three in-between phases per pair. WebGPU Flow New carried its history within each scene. The reference for each prediction was the withheld source frame. The motion mask selects pixels whose endpoint absolute RGB differences sum to more than 24 on the 8-bit scale. The table pools squared error across the selected RGB channels before converting to PSNR. In To Tree and Rush Hour were held out while selecting the blend.

| Motion-region PSNR in dB | Original WebGL | Updated WebGL | WebGPU Flow New |
|---|---:|---:|---:|
| All five clips, 45 predictions | 22.63 | 23.62 | 23.73 |
| Two held-out clips, 18 predictions | 28.32 | 28.81 | 28.96 |
| Synthetic thin foreground branches, 9 predictions | 22.23 | 23.22 | 25.73 |
| Synthetic moving foreground layer, 9 predictions | 32.17 | 34.48 | 34.81 |
| Synthetic crossfade, 9 predictions | 24.75 | 25.22 | 26.92 |

All 45 live-action predictions improved over the original WebGL blend on the motion mask. Across those clips the mean absolute change in prediction error between successive generated frames fell from 12.96 to 11.69 channel levels. WebGPU Flow New measured 11.41. The thin-branch and fade tests show a larger remaining gap. Each scene includes endpoint and single-phase versus combined-output checks.

For timings, each WebGL implementation processes the same five moving pairs plus a repeated static frame. The benchmark warms the shaders, alternates order for 16 rounds per scene, and waits for GPU completion. A full pair includes one motion estimate and all three intermediate frames. Quality is scored at the native 1080p size. Timings at 4K use scaled input and a real 3840×2160 working size. The standalone playback check uses the bundled video and counts canvas submissions.

| Working size | Original full pair P50 / P95, ms | Updated full pair P50 / P95, ms | Three syntheses only, original / updated P50, ms |
|---|---:|---:|---:|
| 1280×720 | 1.87 / 2.41 | 1.85 / 2.13 | 0.66 / 0.65 |
| 1920×1080 | 2.54 / 3.21 | 1.96 / 2.70 | 1.31 / 0.67 |
| 3840×2160 | 5.92 / 7.07 | 4.67 / 5.69 | 3.40 / 2.06 |

These nearest-rank percentiles pool two runs, 192 complete pairs per renderer and size. At 720p the full-pair P95 improved in the first run and rose by 0.11 ms in the second. The updated WebGL-only playback test submitted 117.5 frames/s at 1080p and 115.2 at 4K over six seconds. Both recorded zero GPU-busy skips. The earlier WebGL playback fixture reached 117.5 and 117.8 frames/s respectively.

To reproduce the experiment, download the first 40,435,336 bytes of each source file in the [Xiph collection](https://media.xiph.org/video/derf/). Decode the first 13 frames to zero-indexed PNGs with FFmpeg. Use these short names in the fixture directory.

| File in `video/derf/y4m/` | PNG prefix |
|---|---|
| `park_joy_1080p50.y4m` | `park` |
| `pedestrian_area_1080p25.y4m` | `ped` |
| `old_town_cross_1080p50.y4m` | `town` |
| `in_to_tree_1080p50.y4m` | `tree` |
| `rush_hour_1080p25.y4m` | `rush` |

```sh
ffmpeg -i park_joy_1080p50.y4m -frames:v 13 -start_number 0 frames/park-%02d.png
node benchmarks/optical-flow/run-legacy-api-compare.mjs --quality-frames=frames quality.json 1280x720 1920x1080 3840x2160
```

[Frame errors and per-scene timings](records/2026-11-26/m4-pro-webgl-trajectory.json) · [WebGL-only playback](records/2026-11-26/m4-pro-webgl-trajectory-playback.json)
