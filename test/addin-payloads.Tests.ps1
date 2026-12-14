#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Root,
    [switch]$ManualLayout
)

# A 2027 DLL is also .NET 10. Inspect both assembly references to catch a swapped payload
# without loading any Revit assembly into PowerShell.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
function Assert-References([string]$Path, [int]$Runtime, [int]$Api = 0) {
    if ($PSVersionTable.PSVersion.Major -lt 7) {
        # The script/MSI tests also run under Windows PowerShell, without PEReader.
        if (-not [IO.File]::Exists($Path)) { throw "Missing $Path" }
        return
    }
    $stream = [IO.File]::OpenRead($Path)
    try {
        $reader = [Reflection.PortableExecutable.PEReader]::new($stream)
        try {
            $metadata = [Reflection.Metadata.PEReaderExtensions]::GetMetadataReader($reader)
            $versions = @{}
            foreach ($handle in $metadata.AssemblyReferences) {
                $reference = $metadata.GetAssemblyReference($handle)
                $versions[$metadata.GetString($reference.Name)] = $reference.Version.Major
            }
            if ($versions['System.Runtime'] -ne $Runtime) { throw "$Path must target .NET $Runtime." }
            if ($Api -and $versions['RevitAPIUI'] -ne $Api) { throw "$Path must use Revit API $Api." }
        } finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
}

foreach ($year in '2026', '2027') {
    $directory = (Resolve-Path -LiteralPath (Join-Path $Root $year)).ProviderPath
    $manifest = ([xml](Get-Content -LiteralPath (Join-Path $directory 'DriveIt.addin') -Raw)).RevitAddIns.AddIn
    $base = if ($ManualLayout) { Join-Path $directory 'DriveIt' } else { $directory }
    if (@(Get-ChildItem -LiteralPath $directory -Filter '*.addin' -File -Recurse).Count -ne 1) {
        throw "$year must have exactly one manifest."
    }
    if ($year -eq '2026') {
        if ($manifest.Assembly -cne 'DriveIt\DriveIt.Loader.dll' -or
            $manifest.FullClassName -cne 'DesignsOS.Revit.RuntimeLoader') { throw '2026 must use the runtime loader.' }
        Assert-References (Join-Path $base 'DriveIt.Loader.dll') 8 26
        $runtimes = 8, 10
    } else {
        if ($manifest.Assembly -cne 'DriveIt\DriveIt.Revit.dll' -or
            $manifest.FullClassName -cne 'DriveIt.Revit.App') { throw '2027 must load Drive-It directly.' }
        $runtimes = 10
    }
    foreach ($runtime in $runtimes) {
        $payload = if ($year -eq '2026') { Join-Path $base "net$runtime" } else { $base }
        Assert-References (Join-Path $payload 'DriveIt.Revit.dll') $runtime ([int]$year - 2000)
        Assert-References (Join-Path $payload 'DriveIt.Core.dll') $runtime
        Assert-References (Join-Path $payload 'DriveIt.UI.dll') $runtime
        if (-not (Test-Path -LiteralPath (Join-Path $payload 'Resources/icons/drive_32.png'))) {
            throw "$payload lacks ribbon icons."
        }
        Write-Host "Verified Revit $year / .NET $runtime in $payload"
    }
}
