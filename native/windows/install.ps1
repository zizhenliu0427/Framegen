param(
    [string]$VapourSynthPython,
    [string]$PackagePython = 'python',
    [string]$PluginDir,
    [string]$FsrSdk,
    [string]$ExtensionId
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path "$PSScriptRoot/../..").Path
$output = [IO.Directory]::CreateDirectory("$repo/output/windows").FullName
if (!$VapourSynthPython) {
    $vspipe = (Get-Command vspipe.exe -ErrorAction SilentlyContinue).Source
    if ($vspipe) { $VapourSynthPython = Join-Path (Split-Path $vspipe) 'python.exe' }
}
if (!$VapourSynthPython -or !(Test-Path -LiteralPath $VapourSynthPython)) {
    throw 'Supply -VapourSynthPython with a 64-bit Python interpreter that can import VapourSynth 4.'
}
if (!$PluginDir) {
    $base = [IO.Directory]::CreateDirectory("$output/vs-framegen-0.2.2").FullName
    $archive = "$base/vs-framegen-0.2.2.zip"
    if (!(Test-Path -LiteralPath $archive)) {
        Invoke-WebRequest -UseBasicParsing 'https://github.com/o5-null/vs-framegen/releases/download/v0.2.2/vs-framegen-0.2.2.zip' -OutFile "$archive.part"
        Move-Item -LiteralPath "$archive.part" -Destination $archive -Force
    }
    if ((Get-FileHash -LiteralPath $archive).Hash -ne 'BFA079362644A532B15BE7A1C8796C653F9C7EDBFD5D53F0DB5E341C8038D289') {
        throw "Unexpected vs-framegen archive checksum in $archive"
    }
    tar.exe -xf $archive -C $base vs-plugins/vdlssg.dll vs-plugins/dlss45 vs-plugins/vvfg.dll vs-plugins/vfg
    if ($LASTEXITCODE) { throw 'Extracting vs-framegen failed.' }
    $PluginDir = Join-Path $base 'vs-plugins'
}
if (!$FsrSdk) {
    $revision = 'c6efa6bf7f2027b3ec94f28578bb5965eabb9e55'
    $FsrSdk = "$output/fidelityfx-$revision"
    $files = @('ffx-api/include/ffx_api/ffx_api.h','ffx-api/include/ffx_api/ffx_api_types.h',
               'ffx-api/include/ffx_api/ffx_framegeneration.h','ffx-api/include/ffx_api/dx12/ffx_api_dx12.h',
               'PrebuiltSignedDLL/amd_fidelityfx_dx12.dll','LICENSE.txt')
    foreach ($file in $files) {
        $target = Join-Path $FsrSdk $file
        if (Test-Path -LiteralPath $target) { continue }
        [IO.Directory]::CreateDirectory((Split-Path $target)) | Out-Null
        Invoke-WebRequest -UseBasicParsing "https://raw.githubusercontent.com/GPUOpen-LibrariesAndSDKs/FidelityFX-SDK/$revision/$file" -OutFile "$target.part"
        Move-Item -LiteralPath "$target.part" -Destination $target -Force
    }
}
$build = "$repo/output/windows-build"
cmake -S $PSScriptRoot -B $build -A x64 "-DFSR_SDK=$((Resolve-Path -LiteralPath $FsrSdk).Path)"
if ($LASTEXITCODE) { throw 'Configuring the FSR build failed.' }
cmake --build $build --config Release
if ($LASTEXITCODE) { throw 'Building the FSR worker failed.' }
cmake --install $build --config Release --prefix $output
if ($LASTEXITCODE) { throw 'Installing the FSR worker failed.' }
$options = @{PluginDir=$PluginDir; VapourSynthPython=$VapourSynthPython; PackagePython=$PackagePython}
if ($ExtensionId) { $options.ExtensionId = $ExtensionId }
& "$PSScriptRoot/register-edge.ps1" @options
