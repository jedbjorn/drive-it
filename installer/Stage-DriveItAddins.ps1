#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Destination
)
# The manual bundle has the same binaries as the MSI. Its relative-path manifest sits beside
# the DriveIt folder, directly under Addins/<year>.
$ErrorActionPreference = 'Stop'
foreach ($year in Get-ChildItem -LiteralPath $Source -Directory) {
    $target = Join-Path $Destination $year.Name
    $files = Join-Path $target 'DriveIt'
    New-Item -ItemType Directory -Force -Path $files | Out-Null
    Copy-Item -LiteralPath (Join-Path $year.FullName 'DriveIt.addin') -Destination $target
    Get-ChildItem -LiteralPath $year.FullName | Where-Object { $_.Name -ne 'DriveIt.addin' } |
        Copy-Item -Destination $files -Recurse
}
