#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$StateDirectory,
    [Parameter(Mandatory)][string]$FixtureDirectory,
    [string]$ModulePath,
    [string]$NodePath,
    [string]$OperatorScript
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$env:DRIVE_IT_DATA_DIR = $StateDirectory
if ([string]::IsNullOrWhiteSpace($ModulePath)) {
    $ModulePath = Join-Path (Resolve-Path (Join-Path $PSScriptRoot '..')) 'operator\DriveIt.Operator.psm1'
}
if ([string]::IsNullOrWhiteSpace($NodePath)) {
    $NodePath = (Get-Command node.exe -ErrorAction Stop).Source
}
if ([string]::IsNullOrWhiteSpace($OperatorScript)) {
    $OperatorScript = Join-Path $FixtureDirectory 'operator-stub.mjs'
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'operator-cli.stub') -Destination $OperatorScript
}
$env:DRIVE_IT_OPERATOR_NODE = $NodePath
$env:DRIVE_IT_OPERATOR_SCRIPT = $OperatorScript
Import-Module $ModulePath -Force -DisableNameChecking

function Assert-OperatorTest {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) {
        throw $Message
    }
}

$firstRoot = Join-Path $FixtureDirectory 'workspace-one'
$secondRoot = Join-Path $FixtureDirectory 'workspace-two'
[IO.Directory]::CreateDirectory($firstRoot) | Out-Null
[IO.Directory]::CreateDirectory($secondRoot) | Out-Null

$first = Set-DriveItWorkspace -Root $firstRoot
Assert-OperatorTest ($first.root -eq $firstRoot) 'The initial root was not saved.'
$second = Set-DriveItWorkspace -Root $secondRoot
Assert-OperatorTest ($second.root -eq $secondRoot) 'The root could not be changed.'
Remove-Module DriveIt.Operator
Import-Module $ModulePath -Force -DisableNameChecking
Assert-OperatorTest ((Get-DriveItWorkspace).root -eq $secondRoot) 'The root did not survive a module reload.'

$seed = [ordered]@{
    root = $secondRoot
    history = @(
        [ordered]@{ runId = 'run-1'; status = 'succeeded'; startedAt = '2026-01-01T00:00:00.000Z'; workspaceRoot = 'C:\old-root' },
        [ordered]@{ runId = 'run-2'; status = 'denied'; startedAt = '2026-01-01T00:00:01.000Z'; workspaceRoot = 'C:\new-root' },
        [ordered]@{ runId = 'run-3'; status = 'pending'; startedAt = '2026-01-01T00:00:02.000Z'; workspaceRoot = 'C:\new-root' }
    )
}
[IO.Directory]::CreateDirectory($StateDirectory) | Out-Null
[IO.File]::WriteAllText((Join-Path $StateDirectory 'operator-stub.json'), ($seed | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false))

# Decision #107: the approval commands are gone; history from before it (pending, denied) still lists.
foreach ($removed in @('Get-DriveItPendingApprovals', 'Set-DriveItApprovalDecision')) {
    Assert-OperatorTest ($null -eq (Get-Command -Module DriveIt.Operator -Name $removed -ErrorAction SilentlyContinue)) "$removed is still exported."
}
Assert-OperatorTest ((Get-DriveItRunHistory -Limit 1).runId -eq 'run-3') 'Run history was not newest-first.'
Assert-OperatorTest (((@(Get-DriveItRunHistory) | ForEach-Object { $_.status }) -join ',') -eq 'pending,denied,succeeded') 'Old pending and denied receipts were not listed.'
Set-DriveItWorkspace -Root $firstRoot | Out-Null
Assert-OperatorTest (@(Get-DriveItRunHistory).Count -eq 3) 'Changing the root removed run history.'

Write-Output 'operator tests passed'
