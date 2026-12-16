param([string]$UiAssembly = '', [string]$ChineseMenu = '', [string]$EnglishMenu = '')
$ErrorActionPreference = 'Stop'
if ([bool]$ChineseMenu -ne [bool]$EnglishMenu) { throw 'Provide both localized menus together' }
$repository = Split-Path -Parent $PSScriptRoot
$build = Join-Path $repository '.research\selection-tests'
New-Item -ItemType Directory -Path $build -Force | Out-Null
$framework = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$harness = Join-Path $build 'BridgeSelectionHarness.exe'
& (Join-Path $framework 'csc.exe') /nologo /target:exe ('/out:' + $harness) /reference:System.Xaml.dll ('/reference:' + (Join-Path $framework 'WPF\PresentationFramework.dll')) ('/reference:' + (Join-Path $framework 'WPF\PresentationCore.dll')) ('/reference:' + (Join-Path $framework 'WPF\WindowsBase.dll')) (Join-Path $PSScriptRoot 'BridgeSelectionHarness.cs')
if ($LASTEXITCODE -ne 0) { throw 'Selection harness compilation failed' }
$payloads = if ($UiAssembly) { 'Clr4' } else { 'Clr2', 'Clr4' }
foreach ($payload in $payloads) {
    $arguments = @((Join-Path $repository "bin\bridge\TrainerDeckBridge.$payload.dll"))
    if ($UiAssembly) { $arguments += $UiAssembly }
    elseif ($ChineseMenu) { $arguments += '--fixture' }
    if ($ChineseMenu) { $arguments += @($ChineseMenu, $EnglishMenu) }
    Write-Host "Checking $payload payload in the WPF harness"
    & $harness @arguments
    if ($LASTEXITCODE -ne 0) { throw "Selection harness failed for $payload" }
}
