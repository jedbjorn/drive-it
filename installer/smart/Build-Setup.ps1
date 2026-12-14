[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Msi,
    [Parameter(Mandatory)] [string] $Output,
    [Parameter(Mandatory)] [string] $Icon
)
$ErrorActionPreference = 'Stop'
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $PSScriptRoot 'Setup.cs'
& $compiler /nologo /target:winexe /platform:x64 /optimize+ /reference:System.Windows.Forms.dll `
    "/win32icon:$Icon" "/resource:$Msi,Setup.msi" "/out:$Output" $source
if ($LASTEXITCODE -ne 0) { throw "Setup compiler failed with exit code $LASTEXITCODE" }

# Inspect exactly what the user will extract, including the inner signature.
$assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Resolve-Path $Output).Path))
$stream = $assembly.GetManifestResourceStream('Setup.msi')
try {
    if ((Get-FileHash -InputStream $stream).Hash -ne (Get-FileHash -LiteralPath $Msi).Hash) {
        throw 'Setup does not contain the expected MSI'
    }
} finally { $stream.Dispose() }
