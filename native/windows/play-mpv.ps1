param(
    [Parameter(Mandatory)][string]$Video,
    [ValidateSet('winDLSS','winVFG','winFSR')][string]$Provider = 'winVFG',
    [ValidateSet('auto','2','4')][string]$Factor = 'auto',
    [string]$PluginDir = $env:FRAMEGEN_VS_PLUGINS,
    [string]$Mpv
)
$ErrorActionPreference = 'Stop'
if ($Provider -eq 'winFSR' -and $Factor -eq '4') { throw 'FSR supports up to 2x.' }
if (!$PluginDir -or !$Mpv) {
    $config = Get-Content -LiteralPath "$PSScriptRoot/../../output/windows/host-config.json" -Raw | ConvertFrom-Json
    if (!$PluginDir) { $PluginDir = $config.plugins }
    if (!$Mpv) {
        $Mpv = Join-Path (Split-Path $config.python) 'mpv.exe'
        if (!(Test-Path -LiteralPath $Mpv)) { $Mpv = 'mpv.exe' }
    }
}
$env:FRAMEGEN_WINDOWS_DIR = $PSScriptRoot
$env:FRAMEGEN_VS_PLUGINS = (Resolve-Path -LiteralPath $PluginDir).Path
$env:FRAMEGEN_PROVIDER = $Provider
$env:FRAMEGEN_FACTOR = [string]$Factor
$media = if (Test-Path -LiteralPath $Video) { (Resolve-Path -LiteralPath $Video).Path } else { $Video }
Push-Location $PSScriptRoot
try {
    $filter = '--vf-append=vapoursynth=file=mpv.vpy'
    if ($Factor -eq 'auto') {
        $env:FRAMEGEN_MPV_SCRIPT = Join-Path $PSScriptRoot 'mpv.vpy'
        $env:FRAMEGEN_MPV_WORK_HEIGHT = '1080'
        $env:FRAMEGEN_MPV_MAX_FACTOR = if ($Provider -eq 'winFSR') { '2' } else { '4' }
        $filter = "--script=$PSScriptRoot/../mpv-auto.lua"
    }
    & $Mpv '--hwdec=no' $filter '--' $media
    exit $LASTEXITCODE
} finally { Pop-Location }
