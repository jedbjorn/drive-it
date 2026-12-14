#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$OutputPath
)

# Produces the app/addin tree for the MSI, script installer and manual-install bundle.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$repository = (Resolve-Path (Join-Path $PSScriptRoot '..')).ProviderPath
$version = (Get-Content -LiteralPath (Join-Path $repository 'package.json') -Raw | ConvertFrom-Json).version
$addin = [IO.Path]::GetFullPath($OutputPath)
$project = Join-Path $repository 'src/DriveIt.Revit/DriveIt.Revit.csproj'
$loader = Join-Path $repository 'src/DriveIt.Loader/DriveIt.Loader.csproj'
if ([IO.Directory]::Exists($addin) -and (Get-ChildItem -LiteralPath $addin -Force)) {
    throw "Add-in output must be empty: $addin"
}

# Isolate restore, intermediate and build output by API year. Both years have a net10 build.
foreach ($year in '2026', '2027') {
    $assets = Join-Path $repository "artifacts/build/$year"
    $target = Join-Path $addin $year
    $runtimes = if ($year -eq '2026') { 8, 10 } else { 10 }
    foreach ($runtime in $runtimes) {
        $dest = if ($year -eq '2026') { Join-Path $target "net$runtime" } else { $target }
        & dotnet publish $project -c Release -f "net$runtime.0-windows" --no-self-contained `
            "-p:Version=$version" "-p:RevitYear=$year" --artifacts-path $assets -o $dest
        if ($LASTEXITCODE -ne 0) { throw "Cannot build Drive-It for Revit $year on .NET $runtime." }
        if ($year -eq '2026') { Remove-Item -LiteralPath (Join-Path $dest 'DriveIt.addin') }
    }
}

$target = Join-Path $addin '2026'
& dotnet publish $loader -c Release --no-self-contained "-p:Version=$version" -o $target
if ($LASTEXITCODE -ne 0) { throw 'Cannot build the Revit 2026 runtime loader.' }

# Keep one manifest and the same permanent AddInId across both 2026 runtimes.
$manifest = [xml](Get-Content -LiteralPath (Join-Path $addin '2027/DriveIt.addin') -Raw)
$manifest.RevitAddIns.AddIn.Assembly = 'DriveIt\DriveIt.Loader.dll'
$manifest.RevitAddIns.AddIn.FullClassName = 'DesignsOS.Revit.RuntimeLoader'
$manifest.Save((Join-Path $target 'DriveIt.addin'))
