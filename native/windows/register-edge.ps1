param(
    [Parameter(Mandatory)][string]$PluginDir,
    [Parameter(Mandatory)][string]$VapourSynthPython,
    [ValidatePattern('^[a-p]{32}$')][string]$ExtensionId,
    [string]$PackagePython = 'python'
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path "$PSScriptRoot/../..").Path
$folder = [IO.Directory]::CreateDirectory("$repo/output/windows").FullName
$plugins = (Resolve-Path -LiteralPath $PluginDir).Path
$runtime = (Resolve-Path -LiteralPath $VapourSynthPython).Path
& $runtime -c 'import vapoursynth as vs; print(vs.__version__)'
if ($LASTEXITCODE) { throw 'Choose a Python interpreter with VapourSynth 4 installed.' }
if (!(Test-Path -LiteralPath "$folder/packages/PIL") -or !(Test-Path -LiteralPath "$folder/packages/cv2")) {
    & $PackagePython -m pip --python $runtime install --disable-pip-version-check --only-binary=:all: --target "$folder/packages" 'Pillow>=11,<14' 'opencv-python-headless==4.12.0.88' 'numpy==2.2.6'
    if ($LASTEXITCODE) { throw 'Installing JPEG and motion estimation libraries failed.' }
}
if (!(Test-Path -LiteralPath "$folder/packages/av")) {
    & $PackagePython -m pip --python $runtime install --disable-pip-version-check --only-binary=:all: --no-deps --target "$folder/packages" 'av==17.1.0'
    if ($LASTEXITCODE) { throw 'Installing the VFG video transport failed.' }
}
$launcher = Join-Path $folder 'framegen-windows.exe'
$source = (Resolve-Path -LiteralPath "$PSScriptRoot/Launcher.cs").Path
& "$env:WINDIR/Microsoft.NET/Framework64/v4.0.30319/csc.exe" /nologo /target:exe /reference:System.Web.Extensions.dll "/out:$launcher" $source
if ($LASTEXITCODE) { throw 'Compiling the native host launcher failed.' }
dotnet publish "$PSScriptRoot/desktop/Framegen.csproj" -c Release -r win-x64 --self-contained -o $folder --artifacts-path "$repo/output/windows-dotnet"
if ($LASTEXITCODE) { throw 'Compiling the desktop launcher failed.' }
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Write-JsonFile($path, $value) {
    [IO.File]::WriteAllText($path, ($value | ConvertTo-Json -Depth 4), $utf8)
}
Write-JsonFile "$folder/host-config.json" @{python=$runtime; host="$PSScriptRoot\host.py"; plugins=$plugins}
if (!$ExtensionId) {
    $ext = (Resolve-Path "$repo/extension").Path
    $ext = $ext.Substring(0,1).ToUpperInvariant() + $ext.Substring(1)
    $digest = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::Unicode.GetBytes($ext))
    $ExtensionId = -join ([BitConverter]::ToString($digest,0,16).Replace('-','').ToCharArray() | ForEach-Object { [char](97+[Convert]::ToInt32([string]$_,16)) })
}
$name = 'org.framegen.windows'
$manifest = Join-Path $folder "$name.json"
Write-JsonFile $manifest @{name=$name; description='Framegen Windows interpolation'; type='stdio'; path=$launcher; allowed_origins=@("chrome-extension://$ExtensionId/")}
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Software\Microsoft\Edge\NativeMessagingHosts\$name")
try { $key.SetValue('', $manifest) } finally { $key.Dispose() }
Write-Output "Registered $name for Edge extension $ExtensionId"
